// HALU scheduled Worker: on each cron tick, poll ZONAR for each configured tenant and
// deliver new verified runs. Its only HTTP surface is the authenticated read API (api.js).
//
// Env (vars): HALU_ZONAR_BASE_URL, HALU_ZONAR_SCOPE (e.g. api://<zonar-app-id>/.default),
//             HALU_ENTRA_TENANT_ID, HALU_CLIENT_ID, HALU_TENANTS (comma-separated ZONAR tenant ids),
//             HALU_WEBHOOK_URL (optional)
//             HALU_AGENT_ENABLED=true opens cases and proposes actions; HALU_AGENT_LLM=true lets a
//             model word the drafts; HALU_ACTION_WEBHOOK_URL receives actions a person approved
// Env (secret): HALU_CLIENT_SECRET
// Env (binding): HALU_DB (D1)

import { createEntraTokenProvider } from './entra-token.js';
import { createFindingsClient } from './zonar-findings-client.js';
import { createRunWatcher } from './run-watcher.js';
import { handleHaluApi } from './api.js';
import { renderPage, pageHeaders, newNonce } from './page.js';
import { requireGateOpen, logDecision, GateClosedError, USE_CASE_RECONCILIATION_BRIEFING } from './readiness.js';
import { ingestRun, chaseOverdue } from './agent/agent.js';
import { createD1CursorStore, saveBriefing, markWebhookSent, webhookAlreadySent } from './d1-store.js';

const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const agentEnabled = env => String(env.HALU_AGENT_ENABLED || '').toLowerCase() === 'true';

/** The readiness gate is opt-in: set HALU_REQUIRE_READINESS=true to enforce it (client rollouts). */
export const gateRequired = env => String(env.HALU_REQUIRE_READINESS || '').toLowerCase() === 'true';

export function parseTenants(value) {
  return String(value || '').split(',').map(t => t.trim()).filter(Boolean);
}

function configError(env) {
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('HALU_') && typeof value === 'string' && value.includes('REPLACE_WITH')) return key;
  }
  for (const key of ['HALU_ZONAR_BASE_URL', 'HALU_ZONAR_SCOPE', 'HALU_ENTRA_TENANT_ID', 'HALU_CLIENT_ID', 'HALU_CLIENT_SECRET']) {
    if (!env[key]) return key;
  }
  if (!env.HALU_DB?.prepare) return 'HALU_DB';
  const tenants = parseTenants(env.HALU_TENANTS);
  if (!tenants.length || !tenants.every(t => TENANT_ID.test(t))) return 'HALU_TENANTS';
  try { if (new URL(env.HALU_ZONAR_BASE_URL).protocol !== 'https:') return 'HALU_ZONAR_BASE_URL'; } catch { return 'HALU_ZONAR_BASE_URL'; }
  if (env.HALU_WEBHOOK_URL) {
    try { if (new URL(env.HALU_WEBHOOK_URL).protocol !== 'https:') return 'HALU_WEBHOOK_URL'; } catch { return 'HALU_WEBHOOK_URL'; }
  }
  return null;
}

/** Summary only: headline and totals. Evidence and row-level detail stay in HALU's database. */
export function webhookSummary(payload) {
  return {
    idempotency_key: payload.idempotency_key, tenant_id: payload.tenant_id, run_id: payload.run_id,
    completed_at: payload.briefing.completed_at, total_findings: payload.briefing.total_findings,
    by_severity: payload.briefing.by_severity, headline: payload.finance.headline,
    over_invoiced: payload.finance.over_invoiced, under_invoiced: payload.finance.under_invoiced
  };
}

export async function runHaluPoll(env, { fetchImpl = fetch, log = () => {} } = {}) {
  const missing = configError(env);
  if (missing) { log({ level: 'error', event: 'halu.config_invalid', key: missing }); return { ok: false, error: 'CONFIG_INVALID:' + missing, tenants: [] }; }

  const getToken = createEntraTokenProvider({
    authorityTenantId: env.HALU_ENTRA_TENANT_ID, clientId: env.HALU_CLIENT_ID,
    clientSecret: env.HALU_CLIENT_SECRET, scope: env.HALU_ZONAR_SCOPE, fetchImpl
  });
  const results = [];
  // Tenants are independent: one tenant failing never blocks the others.
  for (const tenantId of parseTenants(env.HALU_TENANTS)) {
    try {
      const client = createFindingsClient({ baseUrl: env.HALU_ZONAR_BASE_URL, tenantId, getToken, fetchImpl });
      const watcher = createRunWatcher({
        client, tenantId, store: createD1CursorStore(env.HALU_DB, tenantId),
        onSkip: s => log({ level: 'warn', event: 'halu.run_skipped', tenant_id: tenantId, ...s }),
        deliver: async payload => {
          // Re-checked for every run: a boundary letter revoked mid-poll stops delivery at once.
          const gate = gateRequired(env) ? await requireGateOpen(env.HALU_DB, tenantId) : null;
          await saveBriefing(env.HALU_DB, payload);
          // The agent starts work on its own; it only ever proposes.
          if (agentEnabled(env)) await ingestRun({ db: env.HALU_DB, env, fetchImpl, tenantId, runId: payload.run_id,
            completedAt: payload.completed_at, findings: payload.findings });
          if (gate) await logDecision(env.HALU_DB, { tenantId, useCaseKey: USE_CASE_RECONCILIATION_BRIEFING, runId: payload.run_id,
            decision: 'delivered', verdict: gate.verdict, boundaryId: gate.boundaryId });
          if (env.HALU_WEBHOOK_URL && !(await webhookAlreadySent(env.HALU_DB, payload.idempotency_key))) {
            const response = await fetchImpl(env.HALU_WEBHOOK_URL, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(webhookSummary(payload)), redirect: 'manual'
            });
            if (!response.ok) throw new Error('WEBHOOK_FAILED:' + response.status);
            await markWebhookSent(env.HALU_DB, payload.idempotency_key);
          }
        }
      });
      // Fail early, before any ZONAR call, if the gate is closed.
      if (gateRequired(env)) await requireGateOpen(env.HALU_DB, tenantId);
      const out = await watcher.pollOnce();
      if (agentEnabled(env)) await chaseOverdue({ db: env.HALU_DB, env, fetchImpl, tenantId });
      results.push({ tenant_id: tenantId, ok: true, delivered: out.delivered.length, skipped: out.skipped.length });
    } catch (error) {
      if (error instanceof GateClosedError) {
        // Expected state, not a fault: nothing is delivered, the cursor does not move, and the
        // backlog flows as soon as the gate opens.
        log({ level: 'warn', event: 'halu.gate_closed', tenant_id: tenantId, verdict: error.verdict });
        results.push({ tenant_id: tenantId, ok: true, gated: true, verdict: error.verdict, delivered: 0, skipped: 0 });
        continue;
      }
      // Log the code only: never the message, which could echo upstream bodies.
      log({ level: 'error', event: 'halu.tenant_poll_failed', tenant_id: tenantId, code: error.code || String(error.message).split(':')[0] });
      results.push({ tenant_id: tenantId, ok: false, error: error.code || String(error.message).split(':')[0] });
    }
  }
  return { ok: results.every(r => r.ok), tenants: results };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runHaluPoll(env, { log: entry => console.log(JSON.stringify(entry)) }));
  },
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/halu/')) return handleHaluApi(request, env);
    if ((path === '/' || path === '/halu') && request.method === 'GET') {
      const nonce = newNonce();
      return new Response(renderPage(nonce), { headers: pageHeaders(nonce) });
    }
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
};
