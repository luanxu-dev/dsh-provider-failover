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

export const name = 'dsh-provider-failover';
export const inject = ['llm', 'agents', 'tools'];

const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const CRED_PATH = path.join(DSH_HOME, '.credentials.yaml');
const CORDIS_PATCH_PATH = path.join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml');
const AGY_TOKEN_PATH = path.join(HOME, '.local', 'state', 'dsh-agy-quota-bridge', 'token');
const AGY_USAGE_URL = 'http://127.0.0.1:18899/v1/usage';
const STATE_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'state.json');

const MAX_EVENTS = 50;
const QUOTA_CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 7_000;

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

function readCredsText() {
  try { return fs.readFileSync(CRED_PATH, 'utf8'); } catch { return ''; }
}

function resolveCredInMemory(envName, credText) {
  if (!envName) return '';
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = credText.match(new RegExp(`^\\s*${escaped}\\s*:\\s*(.+?)\\s*$`, 'm'));
  if (m) {
    let v = m[1].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (v && v.toLowerCase() !== 'null' && v !== '~') return v;
  }
  return process.env[envName] || '';
}

function discoverAccounts() {
  let patch = '';
  try { patch = fs.readFileSync(CORDIS_PATCH_PATH, 'utf8'); } catch {}

  // CommandCode accounts
  const cc = [];
  const ccSec = patch.match(/- id:\s*llm-commandcode\b([\s\S]*?)(?=\n- id:|$)/);
  if (ccSec) {
    const body = ccSec[1];
    const primaryEnv = body.match(/^\s{4}apiKeyEnv:\s*["']?([^\s"'\n]+)/m)?.[1];
    if (primaryEnv) cc.push({ label: 'GOAT 主账号', apiKeyEnv: primaryEnv });
    const acctsMatch = body.match(/accounts:\s*\n([\s\S]*?)(?=\n\s{0,4}[a-zA-Z0-9_-]+:|$)/);
    if (acctsMatch) {
      const blocks = ('\n' + acctsMatch[1]).split(/\n\s*-\s+/);
      for (const blk of blocks.slice(1)) {
        const label = blk.match(/label:\s*["']?([^\n"']+)/)?.[1]?.trim() || 'GOAT 备用';
        const apiKeyEnv = blk.match(/apiKeyEnv:\s*["']?([^\s"'\n]+)/)?.[1];
        if (apiKeyEnv && !cc.some((x) => x.apiKeyEnv === apiKeyEnv)) {
          cc.push({ label, apiKeyEnv });
        }
      }
    }
  }

  // OpenCode Go accounts
  const oc = [];
  let ocBase = 'https://opencode.ai/zen/go/v1';
  const ocSec = patch.match(/- id:\s*opencode-go\b([\s\S]*?)(?=\n- id:|$)/);
  if (ocSec) {
    const body = ocSec[1];
    const base = body.match(/baseURL:\s*["']?([^\s"'\n]+)/)?.[1];
    if (base) ocBase = base.replace(/\/+$/, '');
    const acctsMatch = body.match(/accounts:\s*\n([\s\S]*?)(?=\n\s{0,4}[a-zA-Z0-9_-]+:|$)/);
    if (acctsMatch) {
      const blocks = ('\n' + acctsMatch[1]).split(/\n\s*-\s+/);
      for (const blk of blocks.slice(1)) {
        if (/enabled:\s*false/i.test(blk)) continue;
        const name = blk.match(/name:\s*["']?([^\s"'\n]+)/)?.[1];
        const apiKeyEnv = blk.match(/apiKeyEnv:\s*["']?([^\s"'\n]+)/)?.[1];
        if (apiKeyEnv) oc.push({ label: name || apiKeyEnv.slice(-8), apiKeyEnv });
      }
    }
  }

  return { cc, oc, ocBase };
}

async function fetchJson(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'dsh-provider-failover/0.2', ...headers }, signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    return { ok: true, status: res.status, data: await res.json() };
  } catch (e) {
    return { ok: false, status: null, error: e?.name === 'AbortError' ? 'timeout' : String(e?.message || e).slice(0, 80) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeAllQuotas() {
  const credText = readCredsText();
  const { cc, oc, ocBase } = discoverAccounts();

  const ccPromises = cc.map(async (acc) => {
    const key = resolveCredInMemory(acc.apiKeyEnv, credText);
    if (!key) return { label: acc.label, ok: false, error: 'missing_key', exhausted: true };
    const r = await fetchJson('https://api.commandcode.ai/v1/billing/credits', { Authorization: `Bearer ${key}` });
    if (!r.ok) return { label: acc.label, ok: false, error: r.error, exhausted: r.status === 401 || r.status === 403 || r.status === 402 };
    const c = r.data?.credits || {};
    const wl = r.data?.windowLimits || {};
    const f5 = wl.fiveHour || {};
    const wk = wl.weekly || {};
    const fivePct = f5.cap > 0 ? Math.round((Number(f5.used || 0) / Number(f5.cap)) * 1000) / 10 : null;
    const wkPct = wk.cap > 0 ? Math.round((Number(wk.used || 0) / Number(wk.cap)) * 1000) / 10 : null;
    const exceeded = Boolean(wl.exceeded || f5.exceeded || wk.exceeded || (c.monthlyCredits !== undefined && Number(c.monthlyCredits) <= 0 && Number(c.purchasedCredits || 0) <= 0));
    return {
      label: acc.label,
      ok: true,
      fiveHourUsed: Number(f5.used || 0),
      fiveHourCap: Number(f5.cap || 0),
      fiveHourPct: fivePct,
      fiveHourResetAt: f5.resetAt || null,
      weeklyUsed: Number(wk.used || 0),
      weeklyCap: Number(wk.cap || 0),
      weeklyPct: wkPct,
      weeklyResetAt: wk.resetAt || null,
      monthlyCredits: c.monthlyCredits ?? null,
      purchasedCredits: c.purchasedCredits ?? 0,
      freeCredits: c.freeCredits ?? 0,
      exhausted: exceeded,
    };
  });

  const ocPromises = oc.map(async (acc) => {
    const key = resolveCredInMemory(acc.apiKeyEnv, credText);
    if (!key) return { label: acc.label, ok: false, error: 'missing_key', exhausted: true };
    const r = await fetchJson(`${ocBase}/usage`, { Authorization: `Bearer ${key}` });
    if (!r.ok) return { label: acc.label, ok: false, error: r.error, exhausted: r.status === 401 || r.status === 403 || r.status === 402 };
    const u = r.data?.usage || {};
    const r5 = u.rolling || {};
    const wk = u.weekly || {};
    const mo = u.monthly || {};
    const r5p = r5.percent ?? null;
    const wkp = wk.percent ?? null;
    const mop = mo.percent ?? null;
    const exhausted = (r5p !== null && r5p >= 99) || (wkp !== null && wkp >= 99) || (mop !== null && mop >= 99);
    return {
      label: acc.label,
      ok: true,
      fiveHourPct: r5p,
      fiveHourResetAt: r5.resetsAt || null,
      weeklyPct: wkp,
      weeklyResetAt: wk.resetsAt || null,
      monthlyPct: mop,
      monthlyResetAt: mo.resetsAt || null,
      exhausted,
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

  const providerExhausted = {
    commandcode: commandcode.length > 0 && commandcode.every((a) => a.exhausted),
    'dsh-opencode-go': opencodeGo.length > 0 && opencodeGo.every((a) => a.exhausted),
    'antigravity-helium': Boolean(antigravity.ok && antigravity.exhausted),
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
          store.autoSwitch.activePresetId = preset.id;
          store.autoSwitch.lastSwitchedAt = Date.now();
          savePresetsStore(store);
          recordEvent({ kind: 'team_preset', from: '-', to: preset.id, reason: `${preset.name} (${result.changed}/${changes.length})` });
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
          if (body.snapshotCurrent) {
            const members = loadTeamMembers();
            rules = members.map((m) => ({ match: [m.handle], model: m.model }));
          }
          const preset = {
            id,
            name: pName,
            description: String(body.description || '自定义团队方案').trim(),
            builtin: false,
            autoOrder: 99,
            requiresHealthy: Array.isArray(body.requiresHealthy) ? body.requiresHealthy : [],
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
    return () => {
      for (const d of [d1, d2, dTeam, dPreview, dApply, dBatch, dRollback, dSave, dDel, dAuto]) {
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
