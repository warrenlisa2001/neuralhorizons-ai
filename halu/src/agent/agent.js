// The HALU agent loop. It starts work without being asked:
//   notice  -> open a case for each new gap in a verified run
//   plan    -> pick the department and owner, draft one follow-up per department
//   wait    -> nothing leaves HALU until a person approves
//   chase   -> overdue cases get a reminder, then an escalation (each approved too)
//   close   -> a gap missing from a later run is put up for a person to confirm closed

import { DEFAULT_PLAYBOOK, FALLBACK_PLAY } from './playbook.js';
import { draftMessage } from './draft.js';

export const ACTION_PERMISSION = 'send_follow_up';
const DAY = 86400000;
const CHASES_BEFORE_ESCALATION = 2;
const uid = prefix => prefix + '_' + crypto.randomUUID();
const text = v => (v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function caseKey(f) {
  const ref = f.source.order_id || f.source.record_id || `${f.source.dataset}:row${f.source.row_number}`;
  return `${f.code}|${ref}`;
}

const all = async (db, sql, ...v) => (await db.prepare(sql).bind(...v).all()).results || [];
const run = (db, sql, ...v) => db.prepare(sql).bind(...v).run();
const event = (db, tenantId, caseId, actor, name, at, detail = null) =>
  run(db, 'INSERT INTO halu_case_events(id,tenant_id,case_id,actor,event,detail,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)',
    uid('ev'), tenantId, caseId, actor, name, detail, at);

async function ownerFor(db, tenantId, department) {
  return await db.prepare('SELECT owner_name, owner_contact, escalation_contact FROM halu_owners WHERE tenant_id=?1 AND department=?2')
    .bind(tenantId, department).first() || {};
}

async function propose({ db, env, fetchImpl, tenantId, kind, department, cases, play, at }) {
  const owner = await ownerFor(db, tenantId, department);
  const draft = await draftMessage({ env, fetchImpl, kind, ownerName: owner.owner_name, cases, play });
  const recipient = (kind === 'escalate' ? owner.escalation_contact : owner.owner_contact) || null;
  await run(db, `INSERT INTO halu_actions(id,tenant_id,kind,department,recipient,subject,body,case_ids,drafted_by,created_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`, uid('act'), tenantId, kind, department, recipient, draft.subject, draft.body,
    JSON.stringify(cases.map(c => c.id)), draft.draftedBy, at);
}

/** A draft that mentions a case which has since closed must never be sent. Withdraw it and redraft. */
async function withdrawStale(db, tenantId, at) {
  await run(db, `UPDATE halu_actions SET status='rejected', decided_by='halu', decided_at=?1
    WHERE tenant_id=?2 AND status='pending_approval' AND EXISTS (SELECT 1 FROM json_each(halu_actions.case_ids) j
      JOIN halu_cases c ON c.id=j.value WHERE c.status IN ('closed','check_closed'))`, at, tenantId);
}

/** Cases not yet covered by any pending follow-up, grouped by department and kind of gap. */
async function proposeFollowUps({ db, env, fetchImpl, tenantId, playbook, at }) {
  const waiting = await all(db, `SELECT * FROM halu_cases c WHERE tenant_id=?1 AND status='awaiting_approval'
    AND NOT EXISTS (SELECT 1 FROM halu_actions a, json_each(a.case_ids) j
      WHERE a.tenant_id=c.tenant_id AND a.status='pending_approval' AND j.value=c.id)
    ORDER BY opened_at, case_key`, tenantId);
  const groups = new Map();
  for (const c of waiting) {
    if (!groups.has(c.code)) groups.set(c.code, []);
    groups.get(c.code).push(c);
  }
  for (const [code, cases] of groups) {
    const play = playbook[code] || FALLBACK_PLAY;
    await propose({ db, env, fetchImpl, tenantId, kind: 'follow_up', department: cases[0].department, cases, play, at });
  }
  return groups.size;
}

/** Take in one verified run. Safe to repeat: the same run never opens or drafts anything twice. */
export async function ingestRun({ db, env = {}, fetchImpl = fetch, tenantId, runId, completedAt, findings, playbook = DEFAULT_PLAYBOOK, now = new Date() }) {
  const at = now.toISOString();
  const seenAt = completedAt || at;
  const summary = { opened: 0, reopened: 0, to_check: 0, proposed: 0 };
  const keys = new Set();

  for (const f of findings) {
    const key = caseKey(f);
    if (keys.has(key)) continue;
    keys.add(key);
    const existing = await db.prepare('SELECT id, status, last_seen_at FROM halu_cases WHERE tenant_id=?1 AND case_key=?2').bind(tenantId, key).first();
    if (!existing) {
      const play = playbook[f.code] || FALLBACK_PLAY;
      const owner = await ownerFor(db, tenantId, play.department);
      const id = uid('case');
      await run(db, `INSERT INTO halu_cases(id,tenant_id,case_key,code,severity,department,owner_name,status,order_id,record_id,expected,actual,
        first_run_id,last_run_id,last_seen_at,opened_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'awaiting_approval',?8,?9,?10,?11,?12,?12,?13,?14)`,
        id, tenantId, key, f.code, f.severity, play.department, owner.owner_name || null, f.source.order_id || null,
        f.source.record_id || null, text(f.expected), text(f.actual), runId, seenAt, at);
      await event(db, tenantId, id, 'halu', 'opened', at, runId);
      summary.opened++;
    } else if (seenAt >= existing.last_seen_at) {
      const back = existing.status === 'closed' || existing.status === 'check_closed';
      await run(db, `UPDATE halu_cases SET last_run_id=?1, last_seen_at=?2, expected=?3, actual=?4,
        status=CASE WHEN status IN ('closed','check_closed') THEN 'awaiting_approval' ELSE status END,
        closed_at=NULL, closed_by=NULL WHERE id=?5`, runId, seenAt, text(f.expected), text(f.actual), existing.id);
      if (back) { await event(db, tenantId, existing.id, 'halu', 'reopened', at, runId); summary.reopened++; }
    }
  }

  // Open cases this newer run no longer reports. A file may simply not cover them, so a person confirms.
  const open = await all(db, `SELECT id, case_key FROM halu_cases WHERE tenant_id=?1
    AND status IN ('awaiting_approval','in_progress','on_hold') AND last_seen_at < ?2`, tenantId, seenAt);
  for (const c of open) {
    if (keys.has(c.case_key)) continue;
    await run(db, "UPDATE halu_cases SET status='check_closed' WHERE id=?1", c.id);
    await event(db, tenantId, c.id, 'halu', 'not_in_latest_run', at, runId);
    summary.to_check++;
  }

  await withdrawStale(db, tenantId, at);
  summary.proposed = await proposeFollowUps({ db, env, fetchImpl, tenantId, playbook, at });
  return summary;
}

/** Called on every tick: propose a reminder, then an escalation, for overdue work. */
export async function chaseOverdue({ db, env = {}, fetchImpl = fetch, tenantId, playbook = DEFAULT_PLAYBOOK, now = new Date() }) {
  const at = now.toISOString();
  // Redraft anything left uncovered, for example after a draft was withdrawn.
  await proposeFollowUps({ db, env, fetchImpl, tenantId, playbook, at });
  const due = await all(db, `SELECT * FROM halu_cases c WHERE tenant_id=?1 AND status='in_progress' AND due_at IS NOT NULL AND due_at < ?2
    AND NOT EXISTS (SELECT 1 FROM halu_actions a, json_each(a.case_ids) j
      WHERE a.tenant_id=c.tenant_id AND a.status='pending_approval' AND j.value=c.id)
    ORDER BY due_at, case_key`, tenantId, at);
  const groups = new Map();
  for (const c of due) {
    const kind = c.chase_count >= CHASES_BEFORE_ESCALATION ? 'escalate' : 'chase';
    const key = kind + '|' + c.code;
    if (!groups.has(key)) groups.set(key, { kind, cases: [] });
    groups.get(key).cases.push(c);
  }
  for (const { kind, cases } of groups.values()) {
    await propose({ db, env, fetchImpl, tenantId, kind, department: cases[0].department, cases, play: playbook[cases[0].code] || FALLBACK_PLAY, at });
  }
  return groups.size;
}

async function mayAct(db, tenantId, nowIso) {
  const row = await db.prepare(`SELECT allowed_actions, valid_until FROM halu_boundaries WHERE tenant_id=?1 AND status='active'
    ORDER BY signed_at DESC, id DESC LIMIT 1`).bind(tenantId).first();
  return Boolean(row && (!row.valid_until || row.valid_until > nowIso) && String(row.allowed_actions).split(/\s+/).includes(ACTION_PERMISSION));
}

/**
 * A person approves or rejects a proposed action. Only an approval can send, and only once.
 * `send` delivers to the client's channel. Without one the action stays 'approved' for the
 * person to send themselves; HALU never records something as sent when it was not.
 */
export async function decideAction({ db, tenantId, actionId, approve, by, send = null, requireBoundary = false, playbook = DEFAULT_PLAYBOOK, now = new Date() }) {
  if (!by) return { ok: false, error: 'APPROVER_REQUIRED' };
  const at = now.toISOString();
  if (approve && requireBoundary && !(await mayAct(db, tenantId, at))) return { ok: false, error: 'BOUNDARY_DOES_NOT_PERMIT' };
  const claim = await run(db, `UPDATE halu_actions SET status=?1, decided_by=?2, decided_at=?3
    WHERE id=?4 AND tenant_id=?5 AND status='pending_approval'`, approve ? 'approved' : 'rejected', by, at, actionId, tenantId);
  if (!claim.meta.changes) return { ok: false, error: 'ACTION_NOT_PENDING' };
  const action = await db.prepare('SELECT * FROM halu_actions WHERE id=?1 AND tenant_id=?2').bind(actionId, tenantId).first();

  let status = approve ? 'approved' : 'rejected';
  if (approve && send) {
    try {
      await send({ id: action.id, tenant_id: tenantId, kind: action.kind, department: action.department,
        recipient: action.recipient, subject: action.subject, body: action.body });
      await run(db, "UPDATE halu_actions SET status='sent', sent_at=?1 WHERE id=?2", at, actionId);
      status = 'sent';
    } catch {
      // Hand it back so a person can retry; nothing moves forward on a failed send.
      await run(db, "UPDATE halu_actions SET status='pending_approval', decided_by=NULL, decided_at=NULL WHERE id=?1", actionId);
      return { ok: false, error: 'SEND_FAILED' };
    }
  }

  for (const caseId of JSON.parse(action.case_ids)) {
    const c = await db.prepare('SELECT code, status FROM halu_cases WHERE id=?1 AND tenant_id=?2').bind(caseId, tenantId).first();
    if (!c || c.status === 'closed' || c.status === 'check_closed') continue;
    if (approve) {
      const days = (playbook[c.code] || FALLBACK_PLAY).dueDays;
      await run(db, "UPDATE halu_cases SET status='in_progress', due_at=?1, chase_count=chase_count+?2 WHERE id=?3",
        new Date(now.getTime() + days * DAY).toISOString(), action.kind === 'follow_up' ? 0 : 1, caseId);
    } else {
      await run(db, "UPDATE halu_cases SET status='on_hold' WHERE id=?1", caseId);
    }
    await event(db, tenantId, caseId, by, approve ? `${action.kind}_${status}` : `${action.kind}_rejected`, at, actionId);
  }
  return { ok: true, status };
}

export async function closeCase({ db, tenantId, caseId, by, now = new Date() }) {
  if (!by) return { ok: false, error: 'APPROVER_REQUIRED' };
  const at = now.toISOString();
  const done = await run(db, "UPDATE halu_cases SET status='closed', closed_at=?1, closed_by=?2 WHERE id=?3 AND tenant_id=?4 AND status<>'closed'",
    at, by, caseId, tenantId);
  if (!done.meta.changes) return { ok: false, error: 'CASE_NOT_OPEN' };
  await event(db, tenantId, caseId, by, 'closed', at);
  await withdrawStale(db, tenantId, at);
  return { ok: true };
}

export async function listCases(db, tenantId, status = null) {
  return all(db, `SELECT * FROM halu_cases WHERE tenant_id=?1 AND (?2 IS NULL OR status=?2) ORDER BY opened_at DESC, case_key LIMIT 200`, tenantId, status);
}
export async function listActions(db, tenantId, status = 'pending_approval') {
  const rows = await all(db, 'SELECT * FROM halu_actions WHERE tenant_id=?1 AND status=?2 ORDER BY created_at DESC, id LIMIT 100', tenantId, status);
  return rows.map(r => ({ ...r, case_ids: JSON.parse(r.case_ids) }));
}

/** The KPIs: how much is open, where, and how long closing takes. */
export async function agentSummary(db, tenantId) {
  const byStatus = await all(db, 'SELECT status, COUNT(*) AS n FROM halu_cases WHERE tenant_id=?1 GROUP BY status', tenantId);
  const byDepartment = await all(db, "SELECT department, COUNT(*) AS n FROM halu_cases WHERE tenant_id=?1 AND status<>'closed' GROUP BY department", tenantId);
  const timing = await db.prepare(`SELECT COUNT(*) AS closed, AVG(julianday(closed_at) - julianday(opened_at)) AS days
    FROM halu_cases WHERE tenant_id=?1 AND status='closed'`).bind(tenantId).first();
  return {
    by_status: Object.fromEntries(byStatus.map(r => [r.status, r.n])),
    open_by_department: Object.fromEntries(byDepartment.map(r => [r.department, r.n])),
    closed: timing.closed,
    average_days_to_close: timing.days === null ? null : Math.round(timing.days * 10) / 10
  };
}
