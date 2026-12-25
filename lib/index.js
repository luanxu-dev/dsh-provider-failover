import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MODEL_OPTIONS,
  applyMemberChanges,
  chooseAutoPreset,
  computeDiff,
  loadPresetsStore,
  loadTeamMembers,
  normalizeModel,
  resolvePresetForMember,
  savePresetsStore,
} from './team-presets.js';
import {
  addAccountInPatch,
  discoverAccounts,
  fetchJson,
  listAccountsWithKeys,
  loadAccountNotes,
  loadAccountProfiles,
  probeSingleAccount,
  readCredsText,
  removeAccountInPatch,
  resolveCredInMemory,
  saveAccountNotes,
  saveAccountProfiles,
  setCredentialValue,
  unsetCredentialValue,
  updateAccountMetaInPatch,
} from './accounts.js';

export const name = 'dsh-provider-failover';
export const inject = ['llm', 'agents', 'tools'];

const HOME = os.homedir();
const AGY_TOKEN_PATH = path.join(HOME, '.local', 'state', 'dsh-agy-quota-bridge', 'token');
const AGY_USAGE_URL = 'http://127.0.0.1:18899/v1/usage';
const STATE_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'state.json');

const MAX_EVENTS = 50;
const QUOTA_CACHE_TTL_MS = 60_000;

const MIN_RETRY_AFTER_MS = 30_000;
const MAX_RETRY_AFTER_MS = 2 * 3600_000;
const RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
const WEEKLY_QUOTA_COOLDOWN_MS = 6 * 3600_000;
const MONTHLY_OR_BILLING_COOLDOWN_MS = 24 * 3600_000;
const AUTH_FAILED_COOLDOWN_MS = 24 * 3600_000;
const TRANSIENT_COOLDOWN_MS = 2 * 60_000;

const OVERFLOW_RE = /maximum context length|context[_ ]length[_ ]exceeded|too many tokens|CONTEXT_WINDOW_EXCEEDED/i;
const REFUSAL_RE = /content[ _-]?(?:policy|filter|moderation|refus)|safety[ _-]?(?:policy|system)/i;
const AUTH_CODES = new Set(['AUTH', 'UNAUTHORIZED', 'FORBIDDEN', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID']);
const BILLING_CODES = new Set(['QUOTA', 'INSUFFICIENT_BALANCE', 'ACCOUNT_QUOTA', 'HTTP_402', 'PAYMENT_REQUIRED', 'BILLING']);
const TRANSIENT_CODES = new Set(['RATE_LIMIT', 'TIMEOUT', 'SERVER', 'TRANSPORT', 'EMPTY_RESPONSE']);

const DEFAULT_POOL = [
  { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high', label: 'CommandCode GOAT' },
  { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', label: 'OpenCode Go' },
  { provider: 'antigravity-helium', model: 'gemini-helium-high', label: 'Antigravity Gemini Helium' },
];

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      return {
        providers: raw.providers && typeof raw.providers === 'object' ? raw.providers : {},
        events: Array.isArray(raw.events) ? raw.events.slice(-MAX_EVENTS) : [],
      };
    }
  } catch {}
  return { providers: {}, events: [] };
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
  } catch {}
}

async function probeAllQuotas() {
  const credText = readCredsText();
  const { cc, oc, ocBase } = discoverAccounts(true);

  const ccPromises = cc.map(async (acc) => {
    const key = resolveCredInMemory(acc.apiKeyEnv, credText);
    const res = await probeSingleAccount('commandcode', key, ocBase);
    return {
      label: acc.label,
      apiKeyEnv: acc.apiKeyEnv,
      enabled: acc.enabled !== false,
      note: acc.note || '',
      ...res,
    };
  });

  const ocPromises = oc.map(async (acc) => {
    const key = resolveCredInMemory(acc.apiKeyEnv, credText);
    const res = await probeSingleAccount('opencode-go', key, ocBase);
    return {
      label: acc.label,
      apiKeyEnv: acc.apiKeyEnv,
      enabled: acc.enabled !== false,
      note: acc.note || '',
      ...res,
    };
  });

  const agyPromise = (async () => {
    let tok = '';
    try { tok = fs.readFileSync(AGY_TOKEN_PATH, 'utf8').trim(); } catch {}
    if (!tok) return { ok: false, error: 'missing_bridge_token', exhausted: false };
    const r = await fetchJson(AGY_USAGE_URL, { Authorization: `Bearer ${tok}` });
    if (!r.ok) return { ok: false, error: r.error, exhausted: false };
    const out = { ok: true, gemini5hRem: null, gemini5hResetAt: null, geminiWeeklyRem: null, geminiWeeklyResetAt: null, thirdPartyWeeklyRem: null, exhausted: false };
    for (const grp of (r.data?.data?.groups || [])) {
      const gn = String(grp?.name || '').toLowerCase();
      for (const b of (grp?.buckets || [])) {
        const pct = b?.remaining_fraction != null ? Math.round(Number(b.remaining_fraction) * 1000) / 10 : null;
        if (gn.includes('gemini') && b?.id === 'gemini-5h') { out.gemini5hRem = pct; out.gemini5hResetAt = b.reset_time || null; }
        else if (gn.includes('gemini') && b?.id === 'gemini-weekly') { out.geminiWeeklyRem = pct; out.geminiWeeklyResetAt = b.reset_time || null; }
        else if (b?.id === '3p-weekly') { out.thirdPartyWeeklyRem = pct; }
      }
    }
    out.exhausted = (out.geminiWeeklyRem !== null && out.geminiWeeklyRem <= 0.5) || (out.gemini5hRem !== null && out.gemini5hRem <= 0.5);
    return out;
  })();

  const [commandcode, opencodeGo, antigravity] = await Promise.all([
    Promise.all(ccPromises),
    Promise.all(ocPromises),
    agyPromise,
  ]);

  const activeCc = commandcode.filter((a) => a.enabled);
  const activeOc = opencodeGo.filter((a) => a.enabled);
  const agyExhausted = Boolean(antigravity.ok && antigravity.exhausted);
  const providerExhausted = {
    commandcode: activeCc.length > 0 && activeCc.every((a) => a.exhausted),
    'dsh-opencode-go': activeOc.length > 0 && activeOc.every((a) => a.exhausted),
    'antigravity-helium': agyExhausted,
    'antigravity-carbon': agyExhausted,
    antigravity: agyExhausted,
  };

  return {
    probedAt: new Date().toISOString(),
    commandcode,
    opencodeGo,
    antigravity,
    providerExhausted,
  };
}

function parseRetryAfterMs(failure, now) {
  if (typeof failure?.retryAfterMs === 'number' && Number.isFinite(failure.retryAfterMs) && failure.retryAfterMs > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(failure.retryAfterMs)));
  }
  const headers = failure?.headers;
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== 'retry-after' || typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(Number(trimmed) * 1000)));
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > now) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, parsed - now));
      }
    }
  }
  return null;
}

export function classifyFailure(failure, now = Date.now()) {
  const code = String(failure?.code ?? '').toUpperCase();
  const status = typeof failure?.status === 'number' ? failure.status : undefined;
  const msg = String(failure?.message ?? '');
  const low = msg.toLowerCase();

  if (OVERFLOW_RE.test(msg) || OVERFLOW_RE.test(code)) {
    return { kind: 'overflow', cooldownMs: 0, reason: 'context_overflow' };
  }
  if (code === 'CONTENT_REFUSED' || code === 'CONTENT_FILTER' || REFUSAL_RE.test(msg)) {
    return { kind: 'refusal', cooldownMs: 0, reason: 'content_refusal' };
  }
  if (AUTH_CODES.has(code) || status === 401 || status === 403) {
    return { kind: 'auth_failed', cooldownMs: AUTH_FAILED_COOLDOWN_MS, reason: `auth_failed(${status ?? code})` };
  }
  if (/monthly.*(?:limit|quota|allowance)|credit balance is too low|insufficient[_ ]balance|insufficient_quota|extra usage/i.test(low) || BILLING_CODES.has(code) || status === 402) {
    return { kind: 'quota', cooldownMs: MONTHLY_OR_BILLING_COOLDOWN_MS, reason: 'monthly_or_billing' };
  }
  if (/weekly.*(?:limit|quota|allowance)/i.test(low)) {
    return { kind: 'quota', cooldownMs: WEEKLY_QUOTA_COOLDOWN_MS, reason: 'weekly_quota' };
  }
  if (status === 429 || code === 'RATE_LIMIT' || /rate.?limit|too many requests|rolling.*limit|5[- ]?hour.*limit|usage limit|all .*accounts?.*(?:exhaust|cooldown|limit)|cooling down/i.test(low)) {
    const hint = parseRetryAfterMs(failure, now);
    return { kind: 'rate_limit', cooldownMs: hint ?? RATE_LIMIT_COOLDOWN_MS, reason: hint ? 'rate_limit_retry_after' : 'rate_limit' };
  }
  if (TRANSIENT_CODES.has(code) || (status !== undefined && status >= 500 && status <= 599)) {
    return { kind: 'transient', cooldownMs: TRANSIENT_COOLDOWN_MS, reason: `transient(${status ?? code})` };
  }
  return { kind: 'other', cooldownMs: 0, reason: 'other' };
}

function sameRoute(a, b) {
  return !!a && !!b && a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '');
}

function applySelection(agent, target) {
  const selection = {
    provider: target.provider,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
  };
  const current = agent.model?.current?.() ?? agent.session?.requestHeader?.()?.config;
  if (current && sameRoute({ provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort ? String(current.reasoningEffort) : '' }, target)) {
    return false;
  }
  if (typeof agent.model?.select === 'function') {
    agent.model.select(selection);
    return true;
  }
  if (typeof agent.session?.append === 'function') {
    agent.session.append('request/header', { header: { config: selection }, reason: 'change' });
    return true;
  }
  return false;
}

function sendJson(res, code, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 64_000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

export function apply(ctx, rawConfig = {}) {
  const enabled = rawConfig.enabled !== false;
  const stickyAffinity = rawConfig.stickyAffinity !== false;
  const autoSelectDefault = rawConfig.autoSelectDefault !== false;
  const transientThreshold = Math.max(1, Number(rawConfig.transientFailureThreshold ?? 2));
  const pool = Array.isArray(rawConfig.pool) && rawConfig.pool.length > 0 ? rawConfig.pool : DEFAULT_POOL;
  const poolProviders = new Set(pool.map((p) => p.provider));

  const state = loadState();
  const transientCounts = new Map();
  const sessionPins = new Map();
  const turnAttempts = new Map();
  let quotaCache = { ts: 0, data: null };
  let quotaInFlight = null;

  async function getQuotas(force = false) {
    const now = Date.now();
    if (!force && quotaCache.data && (now - quotaCache.ts) < QUOTA_CACHE_TTL_MS) {
      return quotaCache.data;
    }
    if (quotaInFlight) return quotaInFlight;
    quotaInFlight = probeAllQuotas()
      .then((data) => {
        quotaCache = { ts: Date.now(), data };
        return data;
      })
      .finally(() => { quotaInFlight = null; });
    return quotaInFlight;
  }

  function providerRecord(provider) {
    if (!state.providers[provider]) {
      state.providers[provider] = { cooldownUntil: 0, reason: null, authFailed: false, failures: 0, lastFailureAt: null, lastSuccessAt: null };
    }
    return state.providers[provider];
  }

  function isCooling(provider, now = Date.now()) {
    const rec = state.providers[provider];
    if (!rec) return false;
    if (rec.cooldownUntil && rec.cooldownUntil > now) return true;
    if (rec.cooldownUntil && rec.cooldownUntil <= now) {
      rec.cooldownUntil = 0;
      rec.reason = null;
      rec.authFailed = false;
      saveState(state);
    }
    return false;
  }

  function isQuotaExhausted(provider) {
    return Boolean(quotaCache.data?.providerExhausted?.[provider]);
  }

  function recordEvent(ev) {
    state.events.push({ at: new Date().toISOString(), ...ev });
    if (state.events.length > MAX_EVENTS) state.events = state.events.slice(-MAX_EVENTS);
    saveState(state);
  }

  function pickHealthy(excludeProviders = new Set(), now = Date.now()) {
    for (const entry of pool) {
      if (excludeProviders.has(entry.provider)) continue;
      if (isCooling(entry.provider, now)) continue;
      if (isQuotaExhausted(entry.provider)) continue;
      return entry;
    }
    // Second pass: ignore cached quota exhaustion if everyone looked exhausted
    for (const entry of pool) {
      if (excludeProviders.has(entry.provider)) continue;
      if (isCooling(entry.provider, now)) continue;
      return entry;
    }
    return null;
  }

  function getTurnSet(agent, turn) {
    const key = `${String(agent.session?.id ?? agent.id)}:${String(turn)}`;
    let set = turnAttempts.get(key);
    if (!set) {
      set = new Set();
      turnAttempts.set(key, set);
      if (turnAttempts.size > 500) {
        const first = turnAttempts.keys().next().value;
        if (first !== undefined) turnAttempts.delete(first);
      }
    }
    return set;
  }

  async function buildSnapshot(forceQuota = false) {
    const quotas = await getQuotas(forceQuota);
    const now = Date.now();
    const activePick = pickHealthy(new Set(), now);
    return {
      ok: true,
      enabled,
      stickyAffinity,
      autoSelectDefault,
      activePick: activePick ? { provider: activePick.provider, model: activePick.model, label: activePick.label ?? activePick.provider } : null,
      pool: pool.map((p, i) => {
        const rec = state.providers[p.provider] ?? {};
        const activeCooldown = Boolean(rec.cooldownUntil && rec.cooldownUntil > now);
        const quotaExhausted = Boolean(quotas?.providerExhausted?.[p.provider]);
        return {
          priority: i + 1,
          provider: p.provider,
          model: p.model,
          label: p.label ?? p.provider,
          healthy: !activeCooldown && !quotaExhausted,
          quotaExhausted,
          authFailed: Boolean(activeCooldown && rec.authFailed),
          cooldownReason: activeCooldown ? rec.reason : (quotaExhausted ? 'quota_exhausted' : null),
          cooldownRemainingSec: activeCooldown ? Math.round((rec.cooldownUntil - now) / 1000) : 0,
          failures: rec.failures ?? 0,
          lastSuccessAt: rec.lastSuccessAt ?? null,
        };
      }),
      quotas,
      recentEvents: state.events.slice(-20).reverse(),
    };
  }

  // Warm quota cache quietly at boot without blocking startup
  setTimeout(() => { getQuotas(false).catch(() => {}); }, 3_000);

  // Auto-switch team preset watcher (runs only when user enables autoSwitch in panel)
  const autoTimer = setInterval(async () => {
    try {
      const store = loadPresetsStore();
      if (!store.autoSwitch?.enabled) return;
      const now = Date.now();
      if (store.autoSwitch.lastSwitchedAt && (now - store.autoSwitch.lastSwitchedAt) < store.autoSwitch.cooldownSec * 1000) return;
      const quotas = await getQuotas(false);
      const chosen = chooseAutoPreset(store, quotas, state.providers, now);
      if (!chosen || chosen.id === store.autoSwitch.activePresetId) return;
      const members = loadTeamMembers();
      const changes = computeDiff(members, (m) => resolvePresetForMember(m.handle, chosen));
      if (changes.length === 0) {
        store.autoSwitch.activePresetId = chosen.id;
        savePresetsStore(store);
        return;
      }
      const res = await applyMemberChanges(ctx, members, changes, store, `auto:${chosen.name}`);
      store.autoSwitch.lastSwitchedAt = now;
      store.autoSwitch.activePresetId = chosen.id;
      savePresetsStore(store);
      recordEvent({ kind: 'team_auto_preset', from: '-', to: chosen.id, reason: `${chosen.name} (${res.changed}/${changes.length})` });
      ctx.logger?.warn?.('[dsh-provider-failover] auto-switched team preset to %s (%d/%d)', chosen.id, res.changed, changes.length);
    } catch (err) {
      ctx.logger?.warn?.('[dsh-provider-failover] auto-switch error: %s', String(err?.message || err));
    }
  }, 60_000);
  autoTimer.unref?.();

  const onPreStep = async (payload, next) => {
    if (!enabled) return next();
    const agent = payload?.agent;
    if (!agent) return next();
    const cur = agent.model?.current?.() ?? agent.session?.requestHeader?.()?.config;
    if (!cur || !poolProviders.has(cur.provider)) return next();

    const now = Date.now();
    const sessionId = String(agent.session?.id ?? agent.id);
    const pin = stickyAffinity ? sessionPins.get(sessionId) : null;

    // On brand-new chat (turn 1 / no pin), auto-pick highest-priority healthy provider so user never has to choose manually
    const isFresh = !pin && (payload.turn === 1 || payload.turn === 0 || payload.turn === undefined);
    if (isFresh && autoSelectDefault) {
      await getQuotas(false).catch(() => {});
      const best = pickHealthy(new Set(), Date.now());
      if (best && best.provider !== cur.provider && applySelection(agent, best)) {
        sessionPins.set(sessionId, best.provider);
        recordEvent({ kind: 'auto_pick', session: sessionId.slice(0, 24), from: cur.provider, to: best.provider, model: best.model, reason: 'new_session_best' });
        return next();
      }
      if (best) sessionPins.set(sessionId, best.provider);
      return next();
    }

    if (pin && poolProviders.has(pin) && !isCooling(pin, now) && !isQuotaExhausted(pin) && pin === cur.provider) {
      return next();
    }

    if (isCooling(cur.provider, now) || isQuotaExhausted(cur.provider)) {
      const target = pickHealthy(new Set([cur.provider]), now);
      if (target && applySelection(agent, target)) {
        sessionPins.set(sessionId, target.provider);
        const why = isCooling(cur.provider, now) ? (state.providers[cur.provider]?.reason ?? 'cooldown') : 'quota_exhausted';
        ctx.logger?.warn?.('[dsh-provider-failover] pre-step switched %s -> %s (%s)', cur.provider, target.provider, why);
        recordEvent({ kind: 'pre_step_switch', session: sessionId.slice(0, 24), from: cur.provider, to: target.provider, model: target.model, reason: why });
      }
    } else if (stickyAffinity) {
      sessionPins.set(sessionId, cur.provider);
    }
    return next();
  };

  const onFailure = async (payload, next) => {
    if (!enabled) return next();
    const agent = payload?.agent;
    const failure = payload?.failure;
    if (!agent || !failure) return next();
    const cur = agent.model?.current?.() ?? agent.session?.requestHeader?.()?.config;
    if (!cur || !poolProviders.has(cur.provider)) return next();

    const now = Date.now();
    const cls = classifyFailure(failure, now);
    if (cls.kind === 'overflow' || cls.kind === 'refusal' || cls.kind === 'other') {
      return next();
    }

    const attempted = getTurnSet(agent, payload.turn);
    attempted.add(cur.provider);

    if (cls.kind === 'transient') {
      const c = (transientCounts.get(cur.provider) ?? 0) + 1;
      transientCounts.set(cur.provider, c);
      if (c < transientThreshold) return next();
      transientCounts.delete(cur.provider);
    }

    const rec = providerRecord(cur.provider);
    rec.cooldownUntil = now + cls.cooldownMs;
    rec.reason = cls.reason;
    rec.authFailed = cls.kind === 'auth_failed';
    rec.failures = (rec.failures ?? 0) + 1;
    rec.lastFailureAt = new Date(now).toISOString();

    const sessionId = String(agent.session?.id ?? agent.id);
    if (sessionPins.get(sessionId) === cur.provider) sessionPins.delete(sessionId);

    const target = pickHealthy(attempted, now);
    if (!target) {
      recordEvent({ kind: 'pool_exhausted', session: sessionId.slice(0, 24), from: cur.provider, reason: cls.reason });
      ctx.logger?.warn?.('[dsh-provider-failover] pool exhausted after %s (%s)', cur.provider, cls.reason);
      return next();
    }

    applySelection(agent, target);
    if (stickyAffinity) sessionPins.set(sessionId, target.provider);
    recordEvent({
      kind: 'failover',
      session: sessionId.slice(0, 24),
      from: cur.provider,
      to: target.provider,
      model: target.model,
      reason: cls.reason,
      cooldownUntil: new Date(rec.cooldownUntil).toISOString(),
    });
    ctx.logger?.warn?.('[dsh-provider-failover] failover %s -> %s (%s, cooldown=%ds)', cur.provider, target.provider, cls.reason, Math.round(cls.cooldownMs / 1000));
    return { kind: 'retry' };
  };

  const onRequest = async (payload, next) => {
    const res = await next();
    if (!enabled) return res;
    const cur = payload?.agent?.model?.current?.() ?? payload?.agent?.session?.requestHeader?.()?.config;
    if (cur && poolProviders.has(cur.provider)) {
      transientCounts.delete(cur.provider);
      const rec = providerRecord(cur.provider);
      rec.lastSuccessAt = new Date().toISOString();
    }
    return res;
  };

  const disposers = [
    ctx.on('agent/pre-step', onPreStep),
    ctx.on('agent/request-error', onFailure),
    ctx.on('agent/request', onRequest),
    ctx.tools.register({
      name: 'provider_failover_status',
      description: 'Show unified quota (CommandCode GOAT, OpenCode Go, Antigravity Gemini), active auto-pick, cooldowns, and recent failover events.',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'Force fresh quota probe instead of 60s cache' },
        },
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args) => buildSnapshot(Boolean(args?.refresh)),
    }),
  ];

  // Register authenticated Web API routes for the sidebar quota panel
  ctx.inject(['webServer'], (hostCtx) => {
    const d1 = hostCtx.webServer.register({
      path: '/api/provider-failover/status',
      method: 'GET',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://local');
          const refresh = u.searchParams.get('refresh') === '1';
          const snap = await buildSnapshot(refresh);
          sendJson(res, 200, snap);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const d2 = hostCtx.webServer.register({
      path: '/api/provider-failover/clear-cooldown',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const target = body?.provider;
          if (target) {
            if (state.providers[target]) {
              state.providers[target].cooldownUntil = 0;
              state.providers[target].reason = null;
              state.providers[target].authFailed = false;
            }
          } else {
            for (const rec of Object.values(state.providers)) {
              rec.cooldownUntil = 0;
              rec.reason = null;
              rec.authFailed = false;
            }
          }
          quotaCache = { ts: 0, data: null };
          saveState(state);
          const snap = await buildSnapshot(true);
          sendJson(res, 200, snap);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dTeam = hostCtx.webServer.register({
      path: '/api/provider-failover/team',
      method: 'GET',
      match: 'exact',
      auth: 'required',
      handler: (_req, res) => {
        try {
          const members = loadTeamMembers();
          const store = loadPresetsStore();
          const summary = {};
          for (const m of members) {
            const k = `${m.model.provider}/${m.model.model}`;
            summary[k] = (summary[k] || 0) + 1;
          }
          sendJson(res, 200, {
            ok: true,
            members,
            summary,
            modelOptions: MODEL_OPTIONS,
            presets: store.presets,
            autoSwitch: store.autoSwitch,
            lastSnapshot: store.lastSnapshot ? { savedAt: store.lastSnapshot.savedAt, label: store.lastSnapshot.label, count: store.lastSnapshot.members.length } : null,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dPreview = hostCtx.webServer.register({
      path: '/api/provider-failover/team/preview',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const members = loadTeamMembers();
          const store = loadPresetsStore();
          let changes = [];
          if (body.presetId) {
            const preset = store.presets.find((p) => p.id === body.presetId);
            if (!preset) return sendJson(res, 404, { ok: false, error: 'preset not found' });
            changes = computeDiff(members, (m) => resolvePresetForMember(m.handle, preset));
          } else if (Array.isArray(body.memberIds) && body.model) {
            const target = normalizeModel(body.model);
            if (!target) return sendJson(res, 400, { ok: false, error: 'invalid model' });
            const ids = new Set(body.memberIds);
            changes = computeDiff(members.filter((m) => ids.has(m.memberId)), () => target);
          } else {
            return sendJson(res, 400, { ok: false, error: 'presetId or (memberIds + model) required' });
          }
          sendJson(res, 200, { ok: true, count: changes.length, changes });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dApply = hostCtx.webServer.register({
      path: '/api/provider-failover/team/apply-preset',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const store = loadPresetsStore();
          const preset = store.presets.find((p) => p.id === body.presetId);
          if (!preset) return sendJson(res, 404, { ok: false, error: 'preset not found' });
          const members = loadTeamMembers();
          const changes = computeDiff(members, (m) => resolvePresetForMember(m.handle, preset));
          const result = await applyMemberChanges(ctx, members, changes, store, `preset:${preset.name}`);
          if (!preset.partial) {
            store.autoSwitch.activePresetId = preset.id;
            store.autoSwitch.lastSwitchedAt = Date.now();
            savePresetsStore(store);
          }
          recordEvent({ kind: preset.partial ? 'team_partial_preset' : 'team_preset', from: '-', to: preset.id, reason: `${preset.name} (${result.changed}/${changes.length})` });
          sendJson(res, 200, { ...result, presetId: preset.id });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dBatch = hostCtx.webServer.register({
      path: '/api/provider-failover/team/batch-update',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const target = normalizeModel(body.model);
          if (!Array.isArray(body.memberIds) || body.memberIds.length === 0 || !target) {
            return sendJson(res, 400, { ok: false, error: 'memberIds[] and valid model required' });
          }
          const store = loadPresetsStore();
          const members = loadTeamMembers();
          const ids = new Set(body.memberIds);
          const changes = computeDiff(members.filter((m) => ids.has(m.memberId)), () => target);
          const result = await applyMemberChanges(ctx, members, changes, store, `batch:${target.provider}/${target.model}`);
          recordEvent({ kind: 'team_batch', from: `${changes.length} members`, to: `${target.provider}/${target.model}`, reason: `${result.changed} updated` });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dRollback = hostCtx.webServer.register({
      path: '/api/provider-failover/team/rollback',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (_req, res) => {
        try {
          const store = loadPresetsStore();
          if (!store.lastSnapshot?.members?.length) {
            return sendJson(res, 404, { ok: false, error: 'no snapshot available' });
          }
          const members = loadTeamMembers();
          const prevMap = new Map(store.lastSnapshot.members.map((x) => [x.memberId, normalizeModel(x.model)]));
          const changes = computeDiff(members, (m) => prevMap.get(m.memberId) || null);
          const prevLabel = store.lastSnapshot.label;
          const result = await applyMemberChanges(ctx, members, changes, store, `rollback:${prevLabel}`);
          recordEvent({ kind: 'team_rollback', from: prevLabel, to: 'previous', reason: `${result.changed} restored` });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dSave = hostCtx.webServer.register({
      path: '/api/provider-failover/team/save-preset',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const pName = String(body.name || '').trim();
          if (!pName) return sendJson(res, 400, { ok: false, error: 'name required' });
          const store = loadPresetsStore();
          const id = String(body.id || `custom-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '-');
          let rules = Array.isArray(body.rules) ? body.rules : [];
          let partial = Boolean(body.partial);
          if (body.snapshotCurrent) {
            const members = loadTeamMembers();
            if (Array.isArray(body.memberIds) && body.memberIds.length > 0) {
              const ids = new Set(body.memberIds);
              const targetModel = body.model ? normalizeModel(body.model) : null;
              const picked = members.filter((m) => ids.has(m.memberId));
              rules = targetModel
                ? [{ match: picked.map((m) => m.handle), model: targetModel }]
                : picked.map((m) => ({ match: [m.handle], model: m.model }));
              partial = true;
            } else {
              rules = members.map((m) => ({ match: [m.handle], model: m.model }));
            }
          }
          const preset = {
            id,
            name: pName,
            description: String(body.description || (partial ? '局部设置（仅修改匹配角色）' : '自定义团队方案')).trim(),
            builtin: false,
            partial,
            autoOrder: 99,
            requiresHealthy: partial ? [] : (Array.isArray(body.requiresHealthy) ? body.requiresHealthy : []),
            rules,
          };
          const idx = store.presets.findIndex((p) => p.id === id);
          if (idx >= 0) store.presets[idx] = preset;
          else store.presets.push(preset);
          savePresetsStore(store);
          sendJson(res, 200, { ok: true, preset, presets: store.presets });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dDel = hostCtx.webServer.register({
      path: '/api/provider-failover/team/delete-preset',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const store = loadPresetsStore();
          const target = store.presets.find((p) => p.id === body.presetId);
          if (!target) return sendJson(res, 404, { ok: false, error: 'preset not found' });
          if (target.builtin) return sendJson(res, 400, { ok: false, error: 'cannot delete builtin preset' });
          store.presets = store.presets.filter((p) => p.id !== body.presetId);
          savePresetsStore(store);
          sendJson(res, 200, { ok: true, presets: store.presets });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAuto = hostCtx.webServer.register({
      path: '/api/provider-failover/team/auto-switch',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const store = loadPresetsStore();
          store.autoSwitch.enabled = Boolean(body.enabled);
          if (body.cooldownSec != null) store.autoSwitch.cooldownSec = Math.max(60, Number(body.cooldownSec));
          savePresetsStore(store);
          sendJson(res, 200, { ok: true, autoSwitch: store.autoSwitch });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccList = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts',
      method: 'GET',
      match: 'exact',
      auth: 'required',
      handler: (_req, res) => {
        try {
          sendJson(res, 200, { ok: true, ...listAccountsWithKeys() });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccSave = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/save',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const provider = body.provider === 'commandcode' ? 'commandcode' : (body.provider === 'opencode-go' ? 'opencode-go' : '');
          const apiKeyEnv = String(body.apiKeyEnv || '').trim();
          if (!provider || !apiKeyEnv) return sendJson(res, 400, { ok: false, error: 'provider and apiKeyEnv required' });

          let keyUpdated = false;
          let hotReloaded = false;
          if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
            const kRes = await setCredentialValue(ctx, apiKeyEnv, body.apiKey.trim());
            keyUpdated = true;
            hotReloaded = Boolean(kRes.hotReloaded);
          }

          const metaRes = updateAccountMetaInPatch({
            provider,
            apiKeyEnv,
            label: body.label,
            enabled: body.enabled,
          });

          if (typeof body.note === 'string') {
            const notes = loadAccountNotes();
            const trimmed = body.note.trim();
            if (trimmed) notes[apiKeyEnv] = trimmed;
            else delete notes[apiKeyEnv];
            saveAccountNotes(notes);
          }

          quotaCache = { ts: 0, data: null };
          recordEvent({ kind: 'account_update', from: provider, to: apiKeyEnv, reason: `${metaRes.changed ? 'meta+' : ''}${keyUpdated ? 'key' : 'note'}` });
          sendJson(res, 200, {
            ok: true,
            keyUpdated,
            hotReloaded,
            restartRecommended: metaRes.changed,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccAdd = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/add',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const provider = body.provider === 'commandcode' ? 'commandcode' : (body.provider === 'opencode-go' ? 'opencode-go' : '');
          const label = String(body.label || '').trim();
          const apiKey = String(body.apiKey || '').trim();
          if (!provider || !label || !apiKey) return sendJson(res, 400, { ok: false, error: 'provider, label and apiKey required' });

          const acc = addAccountInPatch({ provider, label, enabled: body.enabled !== false });
          await setCredentialValue(ctx, acc.apiKeyEnv, apiKey);
          if (typeof body.note === 'string' && body.note.trim()) {
            const notes = loadAccountNotes();
            notes[acc.apiKeyEnv] = body.note.trim();
            saveAccountNotes(notes);
          }
          quotaCache = { ts: 0, data: null };
          recordEvent({ kind: 'account_add', from: provider, to: acc.apiKeyEnv, reason: label });
          sendJson(res, 200, { ok: true, account: acc, restartRecommended: true });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccDel = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/delete',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const provider = body.provider === 'commandcode' ? 'commandcode' : (body.provider === 'opencode-go' ? 'opencode-go' : '');
          const apiKeyEnv = String(body.apiKeyEnv || '').trim();
          if (!provider || !apiKeyEnv) return sendJson(res, 400, { ok: false, error: 'provider and apiKeyEnv required' });

          removeAccountInPatch({ provider, apiKeyEnv });
          if (body.deleteKey) {
            await unsetCredentialValue(ctx, apiKeyEnv);
          }
          const notes = loadAccountNotes();
          if (apiKeyEnv in notes) { delete notes[apiKeyEnv]; saveAccountNotes(notes); }
          quotaCache = { ts: 0, data: null };
          recordEvent({ kind: 'account_delete', from: provider, to: apiKeyEnv, reason: body.deleteKey ? 'with_key' : 'config_only' });
          sendJson(res, 200, { ok: true, restartRecommended: true });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccTest = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/test',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const provider = body.provider === 'commandcode' ? 'commandcode' : (body.provider === 'opencode-go' ? 'opencode-go' : '');
          if (!provider) return sendJson(res, 400, { ok: false, error: 'invalid provider' });
          const { ocBase } = discoverAccounts(true);
          let key = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : '';
          if (!key && body.apiKeyEnv) {
            key = resolveCredInMemory(String(body.apiKeyEnv).trim(), readCredsText());
          }
          const result = await probeSingleAccount(provider, key, ocBase);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccProfiles = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/profiles',
      method: 'GET',
      match: 'exact',
      auth: 'required',
      handler: (_req, res) => {
        try {
          const profiles = loadAccountProfiles().map((p) => ({
            id: p.id,
            name: p.name,
            note: p.note || '',
            savedAt: p.savedAt,
            opencodeCount: Array.isArray(p.opencodeGo) ? p.opencodeGo.length : 0,
            commandcodeCount: Array.isArray(p.commandcode) ? p.commandcode.length : 0,
            enabledCount: [...(p.opencodeGo || []), ...(p.commandcode || [])].filter((a) => a.enabled !== false).length,
          }));
          sendJson(res, 200, { ok: true, profiles });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccProfSave = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/profiles/save',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const pName = String(body.name || '').trim();
          if (!pName) return sendJson(res, 400, { ok: false, error: 'profile name required' });
          const snap = listAccountsWithKeys();
          const profiles = loadAccountProfiles();
          const existingIdx = profiles.findIndex((p) => (body.id && p.id === body.id) || p.name === pName);
          const id = existingIdx >= 0 ? profiles[existingIdx].id : `prof-${Date.now()}`;
          const entry = {
            id,
            name: pName,
            note: String(body.note || '').trim(),
            savedAt: new Date().toISOString(),
            opencodeGo: snap.opencodeGo.map((a) => ({
              id: a.id, label: a.label, apiKeyEnv: a.apiKeyEnv, enabled: a.enabled, note: a.note || '', apiKey: a.apiKey || '',
            })),
            commandcode: snap.commandcode.map((a) => ({
              id: a.id, label: a.label, apiKeyEnv: a.apiKeyEnv, enabled: a.enabled, isPrimary: a.isPrimary, note: a.note || '', apiKey: a.apiKey || '',
            })),
          };
          if (existingIdx >= 0) profiles[existingIdx] = entry;
          else profiles.push(entry);
          saveAccountProfiles(profiles);
          sendJson(res, 200, { ok: true, id, overwritten: existingIdx >= 0 });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccProfApply = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/profiles/apply',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const profiles = loadAccountProfiles();
          const target = profiles.find((p) => p.id === body.id);
          if (!target) return sendJson(res, 404, { ok: false, error: 'profile not found' });
          const notes = loadAccountNotes();
          let updated = 0;
          let metaChanged = false;
          for (const [provider, list] of [['opencode-go', target.opencodeGo || []], ['commandcode', target.commandcode || []]]) {
            for (const acc of list) {
              if (!acc.apiKeyEnv) continue;
              if (acc.apiKey && String(acc.apiKey).trim()) {
                await setCredentialValue(ctx, acc.apiKeyEnv, String(acc.apiKey).trim());
              }
              const mr = updateAccountMetaInPatch({
                provider,
                apiKeyEnv: acc.apiKeyEnv,
                label: acc.label,
                enabled: acc.enabled,
              });
              if (mr.changed) metaChanged = true;
              if (acc.note && acc.note.trim()) notes[acc.apiKeyEnv] = acc.note.trim();
              else delete notes[acc.apiKeyEnv];
              updated++;
            }
          }
          saveAccountNotes(notes);
          quotaCache = { ts: 0, data: null };
          recordEvent({ kind: 'account_profile', from: '-', to: target.name, reason: `${updated} accounts restored` });
          sendJson(res, 200, { ok: true, updated, restartRecommended: metaChanged });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    const dAccProfDel = hostCtx.webServer.register({
      path: '/api/provider-failover/accounts/profiles/delete',
      method: 'POST',
      match: 'exact',
      auth: 'required',
      handler: async (req, res) => {
        try {
          const body = JSON.parse((await readBody(req)) || '{}');
          const profiles = loadAccountProfiles();
          const next = profiles.filter((p) => p.id !== body.id);
          if (next.length === profiles.length) return sendJson(res, 404, { ok: false, error: 'profile not found' });
          saveAccountProfiles(next);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });
    return () => {
      for (const d of [d1, d2, dTeam, dPreview, dApply, dBatch, dRollback, dSave, dDel, dAuto, dAccList, dAccSave, dAccAdd, dAccDel, dAccTest, dAccProfiles, dAccProfSave, dAccProfApply, dAccProfDel]) {
        try { if (typeof d === 'function') d(); } catch {}
      }
    };
  });

  ctx.effect?.(() => () => {
    clearInterval(autoTimer);
    for (const d of disposers) {
      try { if (typeof d === 'function') d(); } catch {}
    }
  });
}
