import test from 'node:test';
import assert from 'node:assert/strict';
import { newDb, d1 } from './helpers.mjs';
import { ingestRun, chaseOverdue, decideAction, closeCase, listCases, listActions, agentSummary } from '../src/agent/agent.js';
import { draftMessage } from '../src/agent/draft.js';
import { handleHaluApi } from '../src/api.js';

const f = (code, order, extra = {}) => ({ id: code + order, code, severity: 'high',
  source: { file_id: 'f', dataset: 'orders', row_number: 1, record_id: null, order_id: order }, ...extra });
const gaps = [f('ORDER_NOT_INVOICED', 'SO-1'), f('ORDER_NOT_INVOICED', 'SO-2'), f('ORDER_DELIVERY_QUANTITY_MISMATCH', 'SO-3', { expected: 10, actual: 6 })];
const at = d => new Date(Date.UTC(2026, 10, d, 9));
function world() {
  const sqlite = newDb(); const db = d1(sqlite);
  sqlite.prepare("INSERT INTO halu_owners VALUES('t1','finance','Fatima','fatima@example.test','cfo@example.test')").run();
  const take = (runId, day, findings, tenantId = 't1') => ingestRun({ db, tenantId, runId, completedAt: at(day).toISOString(), findings, now: at(day) });
  return { sqlite, db, take };
}

test('a new run opens cases, assigns owners and drafts one follow-up per kind of gap, once', async () => {
  const w = world();
  assert.deepEqual(await w.take('r1', 1, gaps), { opened: 3, reopened: 0, to_check: 0, proposed: 2 });
  assert.deepEqual(await w.take('r1', 1, gaps), { opened: 0, reopened: 0, to_check: 0, proposed: 0 });
  const actions = await listActions(w.db, 't1');
  assert.equal(actions.length, 2);
  const finance = actions.find(a => a.department === 'finance');
  assert.equal(finance.recipient, 'fatima@example.test');
  assert.match(finance.body, /Hello Fatima[\s\S]*SO-1[\s\S]*SO-2/);
  assert.match(actions.find(a => a.department === 'operations').body, /expected 10, found 6/);
});

test('nothing is sent without approval, an approval sends exactly once, and needs a named person', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  const sent = []; const send = async a => sent.push(a);
  assert.equal(sent.length, 0);
  const [action] = await listActions(w.db, 't1');
  const go = by => decideAction({ db: w.db, tenantId: 't1', actionId: action.id, approve: true, by, send, now: at(1) });
  assert.equal((await go(null)).error, 'APPROVER_REQUIRED');
  assert.deepEqual(await go('user-1'), { ok: true, status: 'sent' });
  assert.equal((await go('user-1')).error, 'ACTION_NOT_PENDING');
  assert.equal(sent.length, 1);
});

test('rejecting puts cases on hold; a failed send stays pending; no channel means approved, never sent', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  const [a, b] = await listActions(w.db, 't1');
  const base = { db: w.db, tenantId: 't1', by: 'u', now: at(1) };
  assert.equal((await decideAction({ ...base, actionId: a.id, approve: true, send: async () => { throw new Error('down'); } })).error, 'SEND_FAILED');
  assert.equal((await listActions(w.db, 't1')).length, 2);
  assert.deepEqual(await decideAction({ ...base, actionId: a.id, approve: true }), { ok: true, status: 'approved' });
  await decideAction({ ...base, actionId: b.id, approve: false });
  assert.ok((await listCases(w.db, 't1', 'on_hold')).length >= 1);
  assert.equal((await w.take('r1', 1, gaps)).proposed, 0, 'a rejected draft is not proposed again');
});

test('overdue work is chased twice and then escalated, each needing approval', async () => {
  const w = world(); await w.take('r1', 1, [gaps[0]]);
  const approve = async day => { const [a] = await listActions(w.db, 't1'); await decideAction({ db: w.db, tenantId: 't1', actionId: a.id, approve: true, by: 'u', now: at(day) }); return a; };
  await approve(1);
  const tick = day => chaseOverdue({ db: w.db, tenantId: 't1', now: at(day) });
  assert.equal(await tick(2), 0, 'not due yet');
  assert.equal(await tick(5), 1); assert.equal(await tick(5), 0, 'no duplicate reminder');
  assert.equal((await approve(5)).kind, 'chase');
  await tick(9); assert.equal((await approve(9)).kind, 'chase');
  await tick(13); const last = await approve(13);
  assert.equal(last.kind, 'escalate'); assert.equal(last.recipient, 'cfo@example.test');
});

test('a gap missing from a newer run is checked by a person, closed, measured and reopened if it returns', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  assert.equal((await w.take('r2', 2, gaps.slice(1))).to_check, 1);
  const [c] = await listCases(w.db, 't1', 'check_closed');
  assert.equal(c.order_id, 'SO-1');
  assert.deepEqual(await closeCase({ db: w.db, tenantId: 't1', caseId: c.id, by: 'u', now: at(3) }), { ok: true });
  const summary = await agentSummary(w.db, 't1');
  assert.equal(summary.closed, 1); assert.equal(summary.average_days_to_close, 2);
  assert.equal((await w.take('r3', 4, gaps)).reopened, 1);
  assert.equal((await w.take('r0', 1, [])).to_check, 0, 'an older run never closes anything');
});

test('one tenant never sees or decides another tenant\'s work', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  const [a] = await listActions(w.db, 't1');
  assert.equal((await listCases(w.db, 't2')).length, 0);
  assert.equal((await decideAction({ db: w.db, tenantId: 't2', actionId: a.id, approve: true, by: 'u' })).error, 'ACTION_NOT_PENDING');
});

test('with the readiness gate on, the signed boundary must permit follow-ups', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  const [a] = await listActions(w.db, 't1');
  const decide = () => decideAction({ db: w.db, tenantId: 't1', actionId: a.id, approve: true, by: 'u', requireBoundary: true });
  assert.equal((await decide()).error, 'BOUNDARY_DOES_NOT_PERMIT');
  w.sqlite.prepare("INSERT INTO halu_boundaries(id,tenant_id,use_case_key,allowed_actions,escalation_owner,signed_by) VALUES('b','t1','reconciliation_briefing','deliver_briefing send_follow_up','FD','CEO')").run();
  assert.equal((await decide()).ok, true);
});

test('a model draft is used only if it keeps every record reference', async () => {
  const input = { env: { HALU_AGENT_LLM: 'true', HALU_ANTHROPIC_API_KEY: 'k' }, kind: 'follow_up', ownerName: 'Sam',
    cases: [{ order_id: 'SO-1' }], play: { title: 'Order not invoiced', ask: 'Check it.', dueDays: 3 } };
  const model = t => async () => new Response(JSON.stringify({ content: [{ type: 'text', text: t }] }));
  assert.equal((await draftMessage({ ...input, fetchImpl: model('Hi Sam, please bill SO-1.') })).draftedBy, 'model');
  assert.equal((await draftMessage({ ...input, fetchImpl: model('Hi Sam, all good.') })).draftedBy, 'template');
});

test('API: only approvers with a known identity can decide', async () => {
  const w = world(); await w.take('r1', 1, gaps);
  const [a] = await listActions(w.db, 't1');
  const env = { HALU_DB: w.db, HALU_ZONAR_BASE_URL: 'https://zonar.example', HALU_TENANTS: 't1' };
  const call = (role, userId, path, body) => handleHaluApi(new Request('https://h.example/api/halu/tenants/t1/' + path,
    { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer x' }, body: body && JSON.stringify(body) }), env,
    { fetchImpl: async () => new Response(JSON.stringify({ authenticated: true, user_id: userId, workspaces: [{ id: 't1', name: 'T', role }] })) });
  assert.equal((await (await call('viewer', 'u1', 'actions')).json()).actions.length, 2);
  assert.equal((await call('viewer', 'u1', 'actions/' + a.id, { approve: true })).status, 403);
  assert.equal((await call('tenant_owner', undefined, 'actions/' + a.id, { approve: true })).status, 503);
  assert.equal((await call('tenant_owner', 'u1', 'actions/' + a.id, { approve: 'yes' })).status, 400);
  assert.equal((await call('tenant_owner', 'u1', 'actions/' + a.id, { approve: true })).status, 200);
  assert.equal((await (await call('tenant_owner', 'u1', 'agent-summary')).json()).by_status.in_progress >= 1, true);
});

test('worker tick: the agent starts work by itself only when switched on', async () => {
  const { runHaluPoll } = await import('../src/worker.js');
  const { SUPPORTED_SCHEMA } = await import('../src/zonar-findings-client.js');
  for (const [enabled, expected] of [['', 0], ['true', 2]]) {
    const w = world();
    const json = b => new Response(JSON.stringify(b));
    const fetchImpl = async url => {
      const u = new URL(url);
      if (u.host === 'login.microsoftonline.com') return json({ access_token: 'T', expires_in: 3600 });
      if (u.pathname.endsWith('/verified-runs')) return json({ schema_version: SUPPORTED_SCHEMA,
        runs: u.searchParams.get('cursor') ? [] : [{ id: 'r1', completed_at: '2026-11-01T09:00:00.000Z' }], page: { has_more: false } });
      return json({ schema_version: SUPPORTED_SCHEMA, run: { id: 'r1', status: 'succeeded', completed_at: '2026-11-01T09:00:00.000Z' },
        findings: gaps, page: { next_cursor: null } });
    };
    const out = await runHaluPoll({ HALU_DB: w.db, HALU_AGENT_ENABLED: enabled, HALU_ZONAR_BASE_URL: 'https://z.example', HALU_ZONAR_SCOPE: 's',
      HALU_ENTRA_TENANT_ID: 'd', HALU_CLIENT_ID: 'c', HALU_CLIENT_SECRET: 'x', HALU_TENANTS: 't1' }, { fetchImpl });
    assert.equal(out.ok, true);
    assert.equal((await listActions(w.db, 't1')).length, expected);
  }
});

test('closing a case withdraws drafts that mention it, and the rest are redrafted', async () => {
  const w = world(); await w.take('r1', 1, gaps.slice(0, 2));
  const [before] = await listActions(w.db, 't1');
  await closeCase({ db: w.db, tenantId: 't1', caseId: before.case_ids[0], by: 'u', now: at(1) });
  assert.equal((await decideAction({ db: w.db, tenantId: 't1', actionId: before.id, approve: true, by: 'u' })).error, 'ACTION_NOT_PENDING');
  await chaseOverdue({ db: w.db, tenantId: 't1', now: at(1) });
  const [after] = await listActions(w.db, 't1');
  assert.deepEqual(after.case_ids, [before.case_ids[1]]);
});

test('a model draft that changes a figure is refused', async () => {
  const draft = await draftMessage({ env: { HALU_AGENT_LLM: 'true', HALU_ANTHROPIC_API_KEY: 'k' }, kind: 'follow_up',
    cases: [{ order_id: 'SO-9', expected: '40', actual: '31' }], play: { title: 'T', ask: 'A', dueDays: 1 },
    fetchImpl: async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'SO-9: expected 40, found 39.' }] })) });
  assert.equal(draft.draftedBy, 'template');
});
