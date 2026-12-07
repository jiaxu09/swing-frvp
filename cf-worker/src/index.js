import { checkTrapAlerts } from './alerts_trap.js';
import { checkFvgAlerts } from './alerts_fvg.js';
import { checkVaBreakoutAlerts } from './alerts_va.js';
import { handlePublicApiRequest } from './public_api.js';

async function runAllChecks(env) {
  const logs = [];
  const log = (msg) => logs.push(msg);

  const results = {};
  try {
    results.trap = await checkTrapAlerts(env, log);
  } catch (err) {
    log('[trap-check] Failed: ' + err.message);
    results.trap = { error: err.message };
  }
  try {
    results.fvg = await checkFvgAlerts(env, log);
  } catch (err) {
    log('[fvg-check] Failed: ' + err.message);
    results.fvg = { error: err.message };
  }
  try {
    results.va = await checkVaBreakoutAlerts(env, log);
  } catch (err) {
    log('[va-check] Failed: ' + err.message);
    results.va = { error: err.message };
  }

  for (const line of logs) console.log(line);
  return { results: results, logs: logs };
}

function extractClientToken(request, url) {
  const fromQuery = url.searchParams.get('secret');
  if (fromQuery) {
    return fromQuery;
  }
  const fromHeader = request.headers.get('x-cron-secret');
  if (fromHeader) {
    return fromHeader;
  }
  return '';
}

async function pingHealthcheck(env, outcome) {
  const url = env.HEALTHCHECK_URL;
  if (!url) return;
  const hadError = ['trap', 'fvg', 'va'].some((k) => outcome.results[k] && outcome.results[k].error);
  const target = hadError ? `${url}/fail` : url;
  try {
    await fetch(target, { method: 'GET' });
  } catch (_) {
    // Best-effort; don't let a healthcheck ping failure break the response.
  }
}

export default {
  // Triggered by cron-job.org hitting this Worker's URL every 5 minutes.
  // Require a shared token (query param or header) so randoms on the
  // internet can't spam-trigger checks / emails.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const publicApiResponse = await handlePublicApiRequest(request, env, url);
    if (publicApiResponse) return publicApiResponse;

    const clientToken = extractClientToken(request, url);
    const expectedToken = env.CRON_SHARED_SECRET;

    if (!expectedToken || clientToken !== expectedToken) {
      return new Response('Forbidden', { status: 403 });
    }

    const outcome = await runAllChecks(env);
    ctx.waitUntil(pingHealthcheck(env, outcome));
    return new Response(JSON.stringify({ ok: true, results: outcome.results, logs: outcome.logs }, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  },

  // Optional: also allow a native Cloudflare Cron Trigger (configured in
  // wrangler.toml under [triggers]) as a backup/alternative to cron-job.org.
  async scheduled(event, env, ctx) {
    const outcome = await runAllChecks(env);
    ctx.waitUntil(pingHealthcheck(env, outcome));
  },
};
