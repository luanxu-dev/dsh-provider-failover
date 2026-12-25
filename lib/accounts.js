import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
export const CRED_PATH = path.join(DSH_HOME, '.credentials.yaml');
export const NOTES_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'account-notes.json');
export const PROFILES_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'account-profiles.json');
const PROBE_TIMEOUT_MS = 7_000;

function detectProfileFromArgs() {
  const argv = process.argv || [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--profile' && argv[i + 1]) return String(argv[i + 1]).trim();
    if (argv[i].startsWith('--profile=')) return argv[i].slice('--profile='.length).trim();
  }
  return '';
}

export function resolveCordisPatchPath() {
  const explicit = process.env.DSH_PROFILE || detectProfileFromArgs();
  if (explicit) {
    const p = path.join(DSH_HOME, 'profiles', explicit, 'cordis.patch.yml');
    if (fs.existsSync(p)) return p;
  }
  // Check cwd if launched inside <DSH_HOME>/profiles/<name>
  try {
    const cwd = path.resolve(process.cwd());
    const profRoot = path.resolve(DSH_HOME, 'profiles');
    if (cwd.startsWith(profRoot + path.sep)) {
      const seg = cwd.slice(profRoot.length + 1).split(path.sep)[0];
      const p = path.join(profRoot, seg, 'cordis.patch.yml');
      if (seg && fs.existsSync(p)) return p;
    }
  } catch {}

  const candidates = [];
  for (const name of ['desktop', 'web']) {
    const p = path.join(DSH_HOME, 'profiles', name, 'cordis.patch.yml');
    if (fs.existsSync(p)) candidates.push(p);
  }
  try {
    const profRoot = path.join(DSH_HOME, 'profiles');
    for (const entry of fs.readdirSync(profRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = path.join(profRoot, entry.name, 'cordis.patch.yml');
      if (fs.existsSync(p) && !candidates.includes(p)) candidates.push(p);
    }
  } catch {}

  // Prefer the profile whose cordis.patch.yml actually configures commandcode or opencode-go
  for (const p of candidates) {
    try {
      const txt = fs.readFileSync(p, 'utf8');
      if (/opencode-go|commandcode/i.test(txt)) return p;
    } catch {}
  }
  return candidates[0] || path.join(DSH_HOME, 'profiles', explicit || 'web', 'cordis.patch.yml');
}

export const CORDIS_PATCH_PATH = resolveCordisPatchPath();

function normalizeEol(s) {
  return String(s || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function detectEol(s) {
  return /\r\n/.test(String(s || '')) ? '\r\n' : '\n';
}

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
  try { return normalizeEol(fs.readFileSync(CRED_PATH, 'utf8')); } catch { return ''; }
}

export function resolveCredInMemory(envName, credText) {
  if (!envName) return '';
  const text = normalizeEol(credText);
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = text.match(new RegExp(`^[ \\t]+${escaped}:\\s*(.+?)\\s*$`, 'm'));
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

function stripQuotes(s) {
  const t = String(s ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function splitTopLevelSections(lines) {
  const sections = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^- (?:id|name):/.test(lines[i])) {
      if (start >= 0) sections.push({ start, end: i });
      start = i;
    }
  }
  if (start >= 0) sections.push({ start, end: lines.length });
  return sections;
}

function findMatchingSection(lines, provider) {
  const idTarget = provider === 'opencode-go' ? 'opencode-go' : 'llm-commandcode';
  const nameRe = provider === 'opencode-go'
    ? /dsh-opencode-go/i
    : /dsh-commandcode-provider/i;
  const sections = splitTopLevelSections(lines);
  // First pass: exact id match (quoted or unquoted)
  for (const sec of sections) {
    const header = lines.slice(sec.start, Math.min(sec.end, sec.start + 4)).join('\n');
    const idm = header.match(/(?:^|\n)(?:- |\s+)id:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/);
    const idVal = stripQuotes(idm?.[1] ?? idm?.[2] ?? idm?.[3] ?? '');
    if (idVal === idTarget) return sec;
  }
  // Second pass: plugin package name match
  for (const sec of sections) {
    const header = lines.slice(sec.start, Math.min(sec.end, sec.start + 4)).join('\n');
    const nm = header.match(/(?:^|\n)(?:- |\s+)name:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/);
    const nameVal = stripQuotes(nm?.[1] ?? nm?.[2] ?? nm?.[3] ?? '');
    if (nameRe.test(nameVal)) return sec;
  }
  return null;
}

function findAccountsRangeInSection(lines, sec) {
  for (let i = sec.start; i < sec.end; i++) {
    const m = lines[i].match(/^(\s+)accounts:\s*$/);
    if (!m) continue;
    const keyIndent = m[1].length;
    let end = sec.end;
    let itemIndent = -1;
    for (let j = i + 1; j < sec.end; j++) {
      const l = lines[j];
      if (l.trim() === '') continue;
      const ind = l.match(/^(\s*)/)[1].length;
      if (ind <= keyIndent) { end = j; break; }
      if (itemIndent < 0 && /^\s*-\s+/.test(l)) itemIndent = ind;
    }
    return { start: i, end, keyIndent, itemIndent: itemIndent >= 0 ? itemIndent : keyIndent + 2 };
  }
  return null;
}

function parseAccountItems(sectionLines, kind) {
  const sec = { start: 0, end: sectionLines.length };
  const range = findAccountsRangeInSection(sectionLines, sec);
  if (!range) return [];
  const kept = sectionLines.slice(range.start + 1, range.end);
  const dashRe = new RegExp(`\\n {${range.itemIndent}}-\\s+`);
  const blocks = ('\n' + kept.join('\n')).split(dashRe);
  const items = [];
  for (const blk of blocks.slice(1)) {
    const id = stripQuotes(blk.match(/^id:\s*(?:"([^"]*)"|'([^']*)'|([^\s\n#]+))/m)?.[1] ?? blk.match(/^id:\s*([^\s\n#]+)/m)?.[1] ?? '');
    const nameMatch = kind === 'opencode-go'
      ? blk.match(/(?:^|\n)\s*name:\s*(?:"([^"]*)"|'([^']*)'|([^\n#]+))/)
      : blk.match(/(?:^|\n)\s*label:\s*(?:"([^"]*)"|'([^']*)'|([^\n#]+))/);
    const label = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim();
    const envMatch = blk.match(/(?:^|\n)\s*apiKeyEnv:\s*(?:"([^"]*)"|'([^']*)'|([^\s\n#]+))/);
    const apiKeyEnv = (envMatch?.[1] ?? envMatch?.[2] ?? envMatch?.[3] ?? '').trim();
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

function findConfigField(sectionLines, field) {
  let configIndent = -1;
  for (const line of sectionLines) {
    const cm = line.match(/^(\s+)config:\s*$/);
    if (cm) { configIndent = cm[1].length; continue; }
    if (configIndent < 0) continue;
    if (line.trim() === '') continue;
    const ind = line.match(/^(\s*)/)[1].length;
    if (ind <= configIndent) break;
    // Match direct children of config: only (not nested inside accounts:)
    if (ind > configIndent + 2) continue;
    const fm = line.match(new RegExp(`^\\s+${field}:\\s*(?:"([^"]*)"|'([^']*)'|([^\\s#\\n]+))`));
    if (fm) return (fm[1] ?? fm[2] ?? fm[3] ?? '').trim();
  }
  return '';
}

export function discoverAccounts(includeDisabled = false, patchOverride = null) {
  const patchPath = patchOverride || resolveCordisPatchPath();
  let patch = '';
  try { patch = normalizeEol(fs.readFileSync(patchPath, 'utf8')); } catch {}
  const lines = patch ? patch.split('\n') : [];
  const notes = loadAccountNotes();
  const credText = readCredsText();

  const cc = [];
  const ccSec = findMatchingSection(lines, 'commandcode');
  if (ccSec) {
    const sLines = lines.slice(ccSec.start, ccSec.end);
    const primaryEnv = findConfigField(sLines, 'apiKeyEnv');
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
    for (const acc of parseAccountItems(sLines, 'commandcode')) {
      if (!includeDisabled && !acc.enabled) continue;
      if (!cc.some((x) => x.apiKeyEnv === acc.apiKeyEnv)) {
        cc.push({ ...acc, note: notes[acc.apiKeyEnv] || '' });
      }
    }
  }
  // Fallback: if no section found in cordis.patch.yml, surface COMMANDCODE_API_KEY if present in credentials/env
  if (cc.length === 0 && resolveCredInMemory('COMMANDCODE_API_KEY', credText)) {
    cc.push({
      id: 'primary',
      label: 'GOAT 主账号',
      apiKeyEnv: 'COMMANDCODE_API_KEY',
      enabled: true,
      isPrimary: true,
      provider: 'commandcode',
      note: notes.COMMANDCODE_API_KEY || '',
    });
  }

  const oc = [];
  let ocBase = 'https://opencode.ai/zen/go/v1';
  const ocSec = findMatchingSection(lines, 'opencode-go');
  if (ocSec) {
    const sLines = lines.slice(ocSec.start, ocSec.end);
    const base = findConfigField(sLines, 'baseURL');
    if (base) ocBase = base.replace(/\/+$/, '');
    for (const acc of parseAccountItems(sLines, 'opencode-go')) {
      if (!includeDisabled && !acc.enabled) continue;
      oc.push({ ...acc, note: notes[acc.apiKeyEnv] || '' });
    }
    // Single-key OpenCode Go config (no accounts: list)
    if (oc.length === 0) {
      const singleEnv = findConfigField(sLines, 'apiKeyEnv');
      if (singleEnv && resolveCredInMemory(singleEnv, credText)) {
        oc.push({
          id: 'default',
          label: 'OpenCode Go 默认',
          apiKeyEnv: singleEnv,
          enabled: true,
          isPrimary: true,
          provider: 'opencode-go',
          note: notes[singleEnv] || '',
        });
      }
    }
  }
  // Fallback: surface OPENCODE_GO_API_KEY if present in credentials/env and no accounts configured
  if (oc.length === 0 && resolveCredInMemory('OPENCODE_GO_API_KEY', credText)) {
    oc.push({
      id: 'default',
      label: 'OpenCode Go 默认',
      apiKeyEnv: 'OPENCODE_GO_API_KEY',
      enabled: true,
      isPrimary: true,
      provider: 'opencode-go',
      note: notes.OPENCODE_GO_API_KEY || '',
    });
  }

  return { cc, oc, ocBase, patchPath };
}

export function listAccountsWithKeys() {
  const { cc, oc, ocBase, patchPath } = discoverAccounts(true);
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
    patchPath,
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
  let orig = '';
  try { orig = fs.readFileSync(CRED_PATH, 'utf8'); } catch {}
  const eol = detectEol(orig);
  const raw = normalizeEol(orig);
  const lines = raw.length ? raw.split('\n') : ['version: 1', 'refs:'];
  while (lines.length && lines[lines.length - 1] === '') lines.pop();

  let refsIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^refs:\s*$/.test(lines[i])) { refsIdx = i; break; }
  }
  const formatted = `  ${envName}: ${value}`;
  if (refsIdx < 0) {
    lines.push('refs:', formatted);
  } else {
    let endIdx = lines.length;
    let foundIdx = -1;
    for (let i = refsIdx + 1; i < lines.length; i++) {
      if (lines[i] !== '' && !/^[ \t]+/.test(lines[i])) { endIdx = i; break; }
      if (new RegExp(`^[ \\t]+${envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`).test(lines[i])) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx >= 0) lines[foundIdx] = formatted;
    else lines.splice(endIdx, 0, formatted);
  }
  writeCredsFileAtomic(lines.join(eol) + eol);
}

function surgicalUnsetCredRef(envName) {
  let orig = '';
  try { orig = fs.readFileSync(CRED_PATH, 'utf8'); } catch { return; }
  const eol = detectEol(orig);
  const lines = normalizeEol(orig).split('\n');
  let refsIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^refs:\s*$/.test(lines[i])) { refsIdx = i; break; }
  }
  if (refsIdx < 0) return;
  const re = new RegExp(`^[ \\t]+${envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);
  const out = [];
  let inRefs = false;
  for (let i = 0; i < lines.length; i++) {
    if (i === refsIdx) { inRefs = true; out.push(lines[i]); continue; }
    if (inRefs && lines[i] !== '' && !/^[ \t]+/.test(lines[i])) inRefs = false;
    if (inRefs && re.test(lines[i])) continue;
    out.push(lines[i]);
  }
  writeCredsFileAtomic(out.join(eol));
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

function writePatchAtomic(patchPath, content) {
  let mode = 0o600;
  try { mode = fs.statSync(patchPath).mode & 0o777; } catch {}
  const tmp = `${patchPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, patchPath);
}

function formatAccountYaml(provider, acc, itemIndent = 6) {
  const pad = ' '.repeat(itemIndent);
  const sub = ' '.repeat(itemIndent + 2);
  if (provider === 'opencode-go') {
    return [
      `${pad}- id: ${acc.id}`,
      `${sub}name: ${yamlScalar(acc.label)}`,
      `${sub}enabled: ${acc.enabled ? 'true' : 'false'}`,
      `${sub}apiKeyEnv: ${acc.apiKeyEnv}`,
    ];
  }
  const out = [
    `${pad}- label: ${yamlScalar(acc.label)}`,
    `${sub}apiKeyEnv: ${acc.apiKeyEnv}`,
  ];
  if (acc.enabled === false) out.push(`${sub}enabled: false`);
  return out;
}

function replaceAccountsInPatch(provider, mutator) {
  const patchPath = resolveCordisPatchPath();
  const orig = fs.readFileSync(patchPath, 'utf8');
  const eol = detectEol(orig);
  const lines = normalizeEol(orig).split('\n');
  const sec = findMatchingSection(lines, provider);
  if (!sec) throw new Error(`Section for ${provider} not found in ${patchPath}`);

  const sLines = lines.slice(sec.start, sec.end);
  const currentItems = parseAccountItems(sLines, provider);
  const nextItems = mutator(currentItems);

  const range = findAccountsRangeInSection(lines, sec);
  const keyIndent = range ? range.keyIndent : 4;
  const itemIndent = range ? range.itemIndent : keyIndent + 2;
  const newLines = [`${' '.repeat(keyIndent)}accounts:`];
  for (const it of nextItems) newLines.push(...formatAccountYaml(provider, it, itemIndent));

  if (range) {
    lines.splice(range.start, range.end - range.start, ...newLines);
  } else {
    let insertAt = sec.end;
    while (insertAt > sec.start && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, ...newLines);
  }
  writePatchAtomic(patchPath, lines.join(eol));
}

export function updateAccountMetaInPatch({ provider, apiKeyEnv, label, enabled }) {
  const patchPath = resolveCordisPatchPath();
  if (fs.existsSync(patchPath)) {
    const lines = normalizeEol(fs.readFileSync(patchPath, 'utf8')).split('\n');
    const sec = findMatchingSection(lines, provider);
    if (sec) {
      const sLines = lines.slice(sec.start, sec.end);
      const prim = findConfigField(sLines, 'apiKeyEnv');
      if (provider === 'commandcode' && prim === apiKeyEnv) return { changed: false, isPrimary: true };
      const existing = parseAccountItems(sLines, provider);
      if (existing.length === 0 && prim === apiKeyEnv) return { changed: false, isPrimary: true };
    } else {
      return { changed: false, isPrimary: true };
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
  const patchPath = resolveCordisPatchPath();
  if (provider === 'commandcode' && fs.existsSync(patchPath)) {
    const lines = normalizeEol(fs.readFileSync(patchPath, 'utf8')).split('\n');
    const sec = findMatchingSection(lines, 'commandcode');
    if (sec) {
      const prim = findConfigField(lines.slice(sec.start, sec.end), 'apiKeyEnv');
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
