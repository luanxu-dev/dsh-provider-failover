import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
export const CRED_PATH = path.join(DSH_HOME, '.credentials.yaml');
export const CORDIS_PATCH_PATH = path.join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml');
export const NOTES_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'account-notes.json');
export const PROFILES_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'account-profiles.json');
const PROBE_TIMEOUT_MS = 7_000;

export function loadAccountProfiles() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROFILES_PATH, 'utf8'));
    if (Array.isArray(raw?.profiles)) return raw.profiles;
  } catch {}
  return [];
}

export function saveAccountProfiles(profiles) {
  fs.mkdirSync(path.dirname(PROFILES_PATH), { recursive: true });
  const tmp = `${PROFILES_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ profiles }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, PROFILES_PATH);
}

export function loadAccountNotes() {
  try {
    const raw = JSON.parse(fs.readFileSync(NOTES_PATH, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    }
  } catch {}
  return {};
}

export function saveAccountNotes(notes) {
  fs.mkdirSync(path.dirname(NOTES_PATH), { recursive: true });
  const tmp = `${NOTES_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(notes, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, NOTES_PATH);
}

export function readCredsText() {
  try { return fs.readFileSync(CRED_PATH, 'utf8'); } catch { return ''; }
}

export function resolveCredInMemory(envName, credText) {
  if (!envName) return '';
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = credText.match(new RegExp(`^  ${escaped}:\\s*(.+?)\\s*$`, 'm'));
  if (m) {
    let v = m[1].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (v && v.toLowerCase() !== 'null' && v !== '~') return v;
  }
  return process.env[envName] || '';
}

function yamlScalar(s) {
  const str = String(s ?? '');
  if (/^[a-zA-Z0-9._@/-]+$/.test(str) && !/^(true|false|null|~|yes|no|on|off)$/i.test(str)) {
    return str;
  }
  return JSON.stringify(str);
}

function findSectionRange(lines, sectionId) {
  const startRe = new RegExp(`^- id:\\s*${sectionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^- id:\s*/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

function parseAccountItems(sectionText, kind) {
  const items = [];
  const startMatch = sectionText.match(/^    accounts:\s*\n/m);
  if (!startMatch || startMatch.index === undefined) return items;
  const blockText = sectionText.slice(startMatch.index + startMatch[0].length);
  const kept = [];
  for (const line of blockText.split('\n')) {
    if (line.trim() === '') { kept.push(line); continue; }
    if (/^      /.test(line)) kept.push(line);
    else break;
  }
  const blocks = ('\n' + kept.join('\n')).split(/\n      -\s+/);
  for (const blk of blocks.slice(1)) {
    const id = blk.match(/^id:\s*["']?([^\s"'\n]+)/m)?.[1]?.trim() || '';
    const nameMatch = kind === 'opencode-go'
      ? blk.match(/(?:^|\n)\s*name:\s*(?:"([^"]*)"|'([^']*)'|([^\n]+))/)
      : blk.match(/(?:^|\n)\s*label:\s*(?:"([^"]*)"|'([^']*)'|([^\n]+))/);
    const label = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim();
    const apiKeyEnv = blk.match(/(?:^|\n)\s*apiKeyEnv:\s*["']?([^\s"'\n]+)/)?.[1]?.trim() || '';
    const enabled = !/(?:^|\n)\s*enabled:\s*false\b/i.test(blk);
    if (!apiKeyEnv) continue;
    items.push({
      id: id || apiKeyEnv.toLowerCase(),
      label: label || apiKeyEnv.slice(-8),
      apiKeyEnv,
      enabled,
      isPrimary: false,
      provider: kind,
    });
  }
  return items;
}

export function discoverAccounts(includeDisabled = false) {
  let patch = '';
  try { patch = fs.readFileSync(CORDIS_PATCH_PATH, 'utf8'); } catch {}
  const notes = loadAccountNotes();

  const cc = [];
  const ccSec = patch.match(/- id:\s*llm-commandcode\b([\s\S]*?)(?=\n- id:|$)/);
  if (ccSec) {
    const body = ccSec[1];
    const primaryEnv = body.match(/^    apiKeyEnv:\s*["']?([^\s"'\n]+)/m)?.[1]?.trim();
    if (primaryEnv) {
      cc.push({
        id: 'primary',
        label: 'GOAT 主账号',
        apiKeyEnv: primaryEnv,
        enabled: true,
        isPrimary: true,
        provider: 'commandcode',
        note: notes[primaryEnv] || '',
      });
    }
    for (const acc of parseAccountItems(body, 'commandcode')) {
      if (!includeDisabled && !acc.enabled) continue;
      if (!cc.some((x) => x.apiKeyEnv === acc.apiKeyEnv)) {
        cc.push({ ...acc, note: notes[acc.apiKeyEnv] || '' });
      }
    }
  }

  const oc = [];
  let ocBase = 'https://opencode.ai/zen/go/v1';
  const ocSec = patch.match(/- id:\s*opencode-go\b([\s\S]*?)(?=\n- id:|$)/);
  if (ocSec) {
    const body = ocSec[1];
    const base = body.match(/^    baseURL:\s*["']?([^\s"'\n]+)/m)?.[1];
    if (base) ocBase = base.replace(/\/+$/, '');
    for (const acc of parseAccountItems(body, 'opencode-go')) {
      if (!includeDisabled && !acc.enabled) continue;
      oc.push({ ...acc, note: notes[acc.apiKeyEnv] || '' });
    }
  }

  return { cc, oc, ocBase };
}

export function listAccountsWithKeys() {
  const { cc, oc, ocBase } = discoverAccounts(true);
  const credText = readCredsText();
  const enrich = (acc) => {
    const apiKey = resolveCredInMemory(acc.apiKeyEnv, credText);
    return {
      ...acc,
      hasKey: Boolean(apiKey),
      apiKey,
    };
  };
  return {
    ocBase,
    opencodeGo: oc.map(enrich),
    commandcode: cc.map(enrich),
  };
}

function writeCredsFileAtomic(content) {
  let mode = 0o600;
  try { mode = fs.statSync(CRED_PATH).mode & 0o777; } catch {}
  const tmp = `${CRED_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, CRED_PATH);
}

function surgicalSetCredRef(envName, value) {
  const raw = readCredsText();
  const lines = raw.length ? raw.split('\n') : ['version: 1', 'refs:'];
  // Strip trailing empty line for predictable insertion
  while (lines.length && lines[lines.length - 1] === '') lines.pop();

  let refsIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'refs:' || /^refs:\s*$/.test(lines[i])) { refsIdx = i; break; }
  }
  const formatted = `  ${envName}: ${value}`;
  if (refsIdx < 0) {
    lines.push('refs:', formatted);
  } else {
    let endIdx = lines.length;
    let foundIdx = -1;
    for (let i = refsIdx + 1; i < lines.length; i++) {
      if (lines[i] !== '' && !/^  /.test(lines[i])) { endIdx = i; break; }
      if (new RegExp(`^  ${envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`).test(lines[i])) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx >= 0) lines[foundIdx] = formatted;
    else lines.splice(endIdx, 0, formatted);
  }
  writeCredsFileAtomic(lines.join('\n') + '\n');
}

function surgicalUnsetCredRef(envName) {
  const raw = readCredsText();
  if (!raw) return;
  const lines = raw.split('\n');
  let refsIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^refs:\s*$/.test(lines[i])) { refsIdx = i; break; }
  }
  if (refsIdx < 0) return;
  const re = new RegExp(`^  ${envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);
  const out = [];
  let inRefs = false;
  for (let i = 0; i < lines.length; i++) {
    if (i === refsIdx) { inRefs = true; out.push(lines[i]); continue; }
    if (inRefs && lines[i] !== '' && !/^  /.test(lines[i])) inRefs = false;
    if (inRefs && re.test(lines[i])) continue;
    out.push(lines[i]);
  }
  writeCredsFileAtomic(out.join('\n'));
}

export async function setCredentialValue(ctx, envName, value) {
  const cleanEnv = String(envName || '').trim();
  if (!/^[A-Z0-9_]{3,96}$/.test(cleanEnv)) {
    throw new Error('Invalid credential env name');
  }
  const cleanVal = String(value ?? '').trim();
  if (!cleanVal) throw new Error('API key cannot be empty');

  const creds = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials;
  if (creds && typeof creds.set === 'function') {
    await creds.set(cleanEnv, cleanVal);
    return { method: 'credentials-service', hotReloaded: true };
  }
  surgicalSetCredRef(cleanEnv, cleanVal);
  return { method: 'file-fallback', hotReloaded: false };
}

export async function unsetCredentialValue(ctx, envName) {
  const cleanEnv = String(envName || '').trim();
  if (!/^[A-Z0-9_]{3,96}$/.test(cleanEnv)) return { method: 'noop' };
  const creds = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials;
  if (creds && typeof creds.unset === 'function') {
    await creds.unset(cleanEnv);
    return { method: 'credentials-service', hotReloaded: true };
  }
  surgicalUnsetCredRef(cleanEnv);
  return { method: 'file-fallback', hotReloaded: false };
}

function writePatchAtomic(content) {
  let mode = 0o600;
  try { mode = fs.statSync(CORDIS_PATCH_PATH).mode & 0o777; } catch {}
  const tmp = `${CORDIS_PATCH_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, CORDIS_PATCH_PATH);
}

function formatAccountYaml(provider, acc) {
  if (provider === 'opencode-go') {
    return [
      `      - id: ${acc.id}`,
      `        name: ${yamlScalar(acc.label)}`,
      `        enabled: ${acc.enabled ? 'true' : 'false'}`,
      `        apiKeyEnv: ${acc.apiKeyEnv}`,
    ];
  }
  const out = [
    `      - label: ${yamlScalar(acc.label)}`,
    `        apiKeyEnv: ${acc.apiKeyEnv}`,
  ];
  if (acc.enabled === false) out.push('        enabled: false');
  return out;
}

function findAccountsRangeInSection(lines, sec) {
  let acctLine = -1;
  for (let i = sec.start; i < sec.end; i++) {
    if (/^    accounts:\s*$/.test(lines[i])) { acctLine = i; break; }
  }
  if (acctLine < 0) return null;
  let end = sec.end;
  for (let i = acctLine + 1; i < sec.end; i++) {
    const l = lines[i];
    if (l.trim() === '') continue;
    if (/^      /.test(l)) continue;
    end = i;
    break;
  }
  return { start: acctLine, end };
}

function replaceAccountsInPatch(provider, mutator) {
  const sectionId = provider === 'opencode-go' ? 'opencode-go' : 'llm-commandcode';
  const raw = fs.readFileSync(CORDIS_PATCH_PATH, 'utf8');
  const lines = raw.split('\n');
  const sec = findSectionRange(lines, sectionId);
  if (!sec) throw new Error(`Section - id: ${sectionId} not found in cordis.patch.yml`);

  const sectionText = lines.slice(sec.start, sec.end).join('\n');
  const currentItems = parseAccountItems(sectionText, provider);
  const nextItems = mutator(currentItems);

  const range = findAccountsRangeInSection(lines, sec);
  const newLines = ['    accounts:'];
  for (const it of nextItems) newLines.push(...formatAccountYaml(provider, it));

  if (range) {
    lines.splice(range.start, range.end - range.start, ...newLines);
  } else {
    // Insert right after config: block header inside the section
    let insertAt = sec.end;
    while (insertAt > sec.start && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, ...newLines);
  }
  writePatchAtomic(lines.join('\n'));
}

export function updateAccountMetaInPatch({ provider, apiKeyEnv, label, enabled }) {
  // Primary CommandCode account sits at top-level apiKeyEnv, not inside accounts:
  if (provider === 'commandcode') {
    const raw = fs.readFileSync(CORDIS_PATCH_PATH, 'utf8');
    const lines = raw.split('\n');
    const sec = findSectionRange(lines, 'llm-commandcode');
    if (sec) {
      const prim = lines.slice(sec.start, sec.end).join('\n').match(/^    apiKeyEnv:\s*["']?([^\s"'\n]+)/m)?.[1]?.trim();
      if (prim === apiKeyEnv) return { changed: false, isPrimary: true };
    }
  }
  let changed = false;
  replaceAccountsInPatch(provider, (items) => items.map((it) => {
    if (it.apiKeyEnv !== apiKeyEnv) return it;
    const nextLabel = label !== undefined && String(label).trim() ? String(label).trim() : it.label;
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : it.enabled;
    if (nextLabel !== it.label || nextEnabled !== it.enabled) changed = true;
    return { ...it, label: nextLabel, enabled: nextEnabled };
  }));
  return { changed, isPrimary: false };
}

export function addAccountInPatch({ provider, label, enabled = true }) {
  const cleanLabel = String(label || '').trim();
  if (!cleanLabel) throw new Error('Account label is required');

  let newAcc;
  replaceAccountsInPatch(provider, (items) => {
    if (provider === 'opencode-go') {
      const hex = crypto.randomBytes(16).toString('hex');
      newAcc = {
        id: hex,
        label: cleanLabel,
        enabled: Boolean(enabled),
        apiKeyEnv: `DSH_OPENCODE_GO_ACCOUNT_${hex.toUpperCase()}`,
      };
    } else {
      const existingNums = new Set();
      for (const it of items) {
        const m = it.apiKeyEnv.match(/^COMMANDCODE_API_KEY_(\d+)$/);
        if (m) existingNums.add(Number(m[1]));
      }
      let n = 2;
      while (existingNums.has(n)) n++;
      newAcc = {
        id: `cc-${n}`,
        label: cleanLabel,
        enabled: Boolean(enabled),
        apiKeyEnv: `COMMANDCODE_API_KEY_${n}`,
      };
    }
    return [...items, newAcc];
  });
  return newAcc;
}

export function removeAccountInPatch({ provider, apiKeyEnv }) {
  if (provider === 'commandcode') {
    const raw = fs.readFileSync(CORDIS_PATCH_PATH, 'utf8');
    const lines = raw.split('\n');
    const sec = findSectionRange(lines, 'llm-commandcode');
    if (sec) {
      const prim = lines.slice(sec.start, sec.end).join('\n').match(/^    apiKeyEnv:\s*["']?([^\s"'\n]+)/m)?.[1]?.trim();
      if (prim === apiKeyEnv) {
        throw new Error('Cannot delete primary CommandCode account; you can edit its key or note instead.');
      }
    }
  }
  let removed = false;
  replaceAccountsInPatch(provider, (items) => {
    const next = items.filter((it) => it.apiKeyEnv !== apiKeyEnv);
    if (next.length === items.length) throw new Error('Account not found');
    if (provider === 'opencode-go' && next.length === 0) {
      throw new Error('Cannot remove the last OpenCode Go account');
    }
    removed = true;
    return next;
  });
  return { removed };
}

export async function fetchJson(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'dsh-provider-failover/0.4', ...headers },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    return { ok: true, status: res.status, data: await res.json() };
  } catch (e) {
    return { ok: false, status: null, error: e?.name === 'AbortError' ? 'timeout' : String(e?.message || e).slice(0, 80) };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeSingleAccount(provider, apiKey, ocBase = 'https://opencode.ai/zen/go/v1') {
  if (!apiKey) return { ok: false, error: 'missing_key', exhausted: true };
  if (provider === 'commandcode') {
    const r = await fetchJson('https://api.commandcode.ai/v1/billing/credits', { Authorization: `Bearer ${apiKey}` });
    if (!r.ok) return { ok: false, status: r.status, error: r.error, exhausted: r.status === 401 || r.status === 403 || r.status === 402 };
    const c = r.data?.credits || {};
    const wl = r.data?.windowLimits || {};
    const f5 = wl.fiveHour || {};
    const wk = wl.weekly || {};
    const fivePct = f5.cap > 0 ? Math.round((Number(f5.used || 0) / Number(f5.cap)) * 1000) / 10 : null;
    const wkPct = wk.cap > 0 ? Math.round((Number(wk.used || 0) / Number(wk.cap)) * 1000) / 10 : null;
    const exceeded = Boolean(wl.exceeded || f5.exceeded || wk.exceeded || (c.monthlyCredits !== undefined && Number(c.monthlyCredits) <= 0 && Number(c.purchasedCredits || 0) <= 0));
    return {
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
  }
  const r = await fetchJson(`${ocBase.replace(/\/+$/, '')}/usage`, { Authorization: `Bearer ${apiKey}` });
  if (!r.ok) return { ok: false, status: r.status, error: r.error, exhausted: r.status === 401 || r.status === 403 || r.status === 402 };
  const u = r.data?.usage || {};
  const r5 = u.rolling || {};
  const wk = u.weekly || {};
  const mo = u.monthly || {};
  const r5p = r5.percent ?? null;
  const wkp = wk.percent ?? null;
  const mop = mo.percent ?? null;
  const exhausted = (r5p !== null && r5p >= 99) || (wkp !== null && wkp >= 99) || (mop !== null && mop >= 99);
  return {
    ok: true,
    fiveHourPct: r5p,
    fiveHourResetAt: r5.resetsAt || null,
    weeklyPct: wkp,
    weeklyResetAt: wk.resetsAt || null,
    monthlyPct: mop,
    monthlyResetAt: mo.resetsAt || null,
    exhausted,
  };
}
