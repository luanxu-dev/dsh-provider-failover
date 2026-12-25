import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const TEAM_DB_PATH = path.join(DSH_HOME, 'storages', 'agent_team.sqlite');
export const PRESETS_PATH = path.join(HOME, '.local', 'state', 'dsh-provider-failover', 'team-presets.json');

export const TOP_BRAIN_PATTERNS = [
  'chief',
  '*-strategist*',
  '*-architect*',
  '*-analyst*',
  '*-planner*',
  '*-director*',
];

export const MODEL_OPTIONS = [
  { id: 'agy-carbon', label: 'Antigravity · Gemini Carbon High（顶级大脑）', model: { provider: 'antigravity-carbon', model: 'gemini-4-carbon-high', reasoningEffort: 'high' } },
  { id: 'cc-v41f', label: 'CommandCode GOAT · DeepSeek V4.1 Flash', model: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high' } },
  { id: 'cc-v4f', label: 'CommandCode GOAT · DeepSeek V4 Flash', model: { provider: 'commandcode', model: 'deepseek/deepseek-v4-flash', reasoningEffort: 'high' } },
  { id: 'oc-v41f', label: 'OpenCode Go · DeepSeek V4.1 Flash', model: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
  { id: 'agy-helium', label: 'Antigravity · Gemini Helium High', model: { provider: 'antigravity-helium', model: 'gemini-helium-high' } },
  { id: 'agy-neon', label: 'Antigravity · Gemini Neon High', model: { provider: 'antigravity', model: 'gemini-4-neon-high', reasoningEffort: 'high' } },
];

export const DEFAULT_PRESETS = [
  {
    id: 'top-brains-carbon',
    name: '仅设顶级大脑 → Carbon High',
    description: '局部设置（不动 PM / Builder / Reviewer）：仅将所有策划、策略、架构与总参谋大脑（chief / strategist / architect / analyst）切换为 Gemini Carbon High。',
    builtin: true,
    partial: true,
    requiresHealthy: [],
    rules: [
      { match: TOP_BRAIN_PATTERNS, model: { provider: 'antigravity-carbon', model: 'gemini-4-carbon-high', reasoningEffort: 'high' } },
    ],
  },
  {
    id: 'primary',
    name: '主力（GOAT + Helium）',
    description: 'PM/Builder 走 CommandCode GOAT，Reviewer/Architect/Strategist 与视觉/分析角色走 Helium。',
    builtin: true,
    autoOrder: 1,
    requiresHealthy: ['commandcode', 'antigravity-helium'],
    rules: [
      { match: ['*-pm', 'chief', '*-builder*'], model: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high' } },
      { match: ['*-reviewer*', '*-architect*', '*-strategist*', 'xops-*', 'dy-*', 'mev-*'], model: { provider: 'antigravity-helium', model: 'gemini-helium-high' } },
      { match: ['*'], model: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high' } },
    ],
  },
  {
    id: 'no-helium',
    name: 'Helium 到期（全量 GOAT）',
    description: 'Gemini 额度耗尽时，全员切到 CommandCode GOAT DeepSeek V4.1 Flash。',
    builtin: true,
    autoOrder: 2,
    requiresHealthy: ['commandcode'],
    rules: [
      { match: ['*'], model: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high' } },
    ],
  },
  {
    id: 'no-goat',
    name: 'GOAT 到期（OpenCode Go + Helium）',
    description: 'CommandCode 耗尽时，PM/Builder 回退 OpenCode Go，其余保持 Helium。',
    builtin: true,
    autoOrder: 3,
    requiresHealthy: ['dsh-opencode-go', 'antigravity-helium'],
    rules: [
      { match: ['*-pm', 'chief', '*-builder*'], model: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
      { match: ['*-reviewer*', '*-architect*', '*-strategist*', 'xops-*', 'dy-*', 'mev-*'], model: { provider: 'antigravity-helium', model: 'gemini-helium-high' } },
      { match: ['*'], model: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } },
    ],
  },
  {
    id: 'helium-only',
    name: '两家全到期（全量 Helium）',
    description: 'GOAT 与 OpenCode Go 均耗尽时，全员暂走 Antigravity Gemini Helium。',
    builtin: true,
    autoOrder: 4,
    requiresHealthy: ['antigravity-helium'],
    rules: [
      { match: ['*'], model: { provider: 'antigravity-helium', model: 'gemini-helium-high' } },
    ],
  },
];

export function matchPattern(handle, pattern) {
  const h = String(handle || '').toLowerCase();
  const p = String(pattern || '').trim().toLowerCase();
  if (!p) return false;
  if (p === '*') return true;
  const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(h);
}

export function normalizeModel(m) {
  if (!m || !m.provider || !m.model) return null;
  const out = { provider: String(m.provider).trim(), model: String(m.model).trim() };
  if (m.reasoningEffort && String(m.reasoningEffort).trim()) {
    out.reasoningEffort = String(m.reasoningEffort).trim();
  }
  return out;
}

export function sameModel(a, b) {
  if (!a || !b) return false;
  return a.provider === b.provider
    && a.model === b.model
    && String(a.reasoningEffort || '') === String(b.reasoningEffort || '');
}

export function modelKey(m) {
  if (!m || !m.provider) return '(unset)';
  return `${m.provider}/${m.model}${m.reasoningEffort ? ` (${m.reasoningEffort})` : ''}`;
}

export function resolvePresetForMember(handle, preset) {
  const rules = Array.isArray(preset?.rules) ? preset.rules : [];
  for (const r of rules) {
    const pats = Array.isArray(r.match) ? r.match : (typeof r.match === 'string' ? [r.match] : []);
    if (pats.some((p) => matchPattern(handle, p))) {
      return normalizeModel(r.model);
    }
  }
  return null;
}

export function computeDiff(members, resolveTarget) {
  const changes = [];
  for (const m of members) {
    const to = resolveTarget(m);
    if (!to) continue;
    if (sameModel(m.model, to)) continue;
    changes.push({
      memberId: m.memberId,
      workspaceId: m.workspaceId,
      handle: m.handle,
      workspaceName: m.workspaceName,
      from: m.model,
      to,
    });
  }
  return changes;
}

export function isTopBrain(handle) {
  return TOP_BRAIN_PATTERNS.some((p) => matchPattern(handle, p));
}

export function loadPresetsStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      let presets = Array.isArray(raw.presets) && raw.presets.length > 0 ? raw.presets : structuredClone(DEFAULT_PRESETS);
      // Merge any newly added builtin presets from DEFAULT_PRESETS while preserving user presets
      const existingIds = new Set(presets.map((p) => p.id));
      const missingBuiltins = DEFAULT_PRESETS.filter((p) => p.builtin && !existingIds.has(p.id)).map((p) => structuredClone(p));
      if (missingBuiltins.length > 0) {
        presets = [...missingBuiltins, ...presets];
      }
      return {
        autoSwitch: {
          enabled: Boolean(raw.autoSwitch?.enabled),
          cooldownSec: Math.max(60, Number(raw.autoSwitch?.cooldownSec ?? 900)),
          lastSwitchedAt: Number(raw.autoSwitch?.lastSwitchedAt ?? 0),
          activePresetId: raw.autoSwitch?.activePresetId || null,
        },
        presets,
        lastSnapshot: raw.lastSnapshot && Array.isArray(raw.lastSnapshot.members) ? raw.lastSnapshot : null,
      };
    }
  } catch {}
  return {
    autoSwitch: { enabled: false, cooldownSec: 900, lastSwitchedAt: 0, activePresetId: null },
    presets: structuredClone(DEFAULT_PRESETS),
    lastSnapshot: null,
  };
}

export function savePresetsStore(store) {
  fs.mkdirSync(path.dirname(PRESETS_PATH), { recursive: true });
  const tmp = `${PRESETS_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, PRESETS_PATH);
}

export function loadTeamMembers() {
  if (!fs.existsSync(TEAM_DB_PATH)) return [];
  const db = new DatabaseSync(TEAM_DB_PATH, { readOnly: true });
  let rows = [];
  try {
    rows = db.prepare('SELECT value FROM u_agent_team_operations ORDER BY rowid').all();
  } finally {
    db.close();
  }
  const wsLabels = new Map();
  const members = new Map();
  for (const r of rows) {
    let o;
    try { o = JSON.parse(r.value); } catch { continue; }
    const d = o?.data || {};
    const p = d.project;
    if (p && p.workspaceId && p.name) {
      if (!wsLabels.has(p.workspaceId)) wsLabels.set(p.workspaceId, new Set());
      wsLabels.get(p.workspaceId).add(p.name);
    }
    const m = d.member;
    if (m && m.memberId) {
      if (m.state === 'enabled') {
        const wsId = d.workspaceId || m.workspaceId || '';
        members.set(m.memberId, {
          memberId: m.memberId,
          workspaceId: wsId,
          workspaceName: wsLabels.has(wsId) ? [...wsLabels.get(wsId)].join(', ') : wsId.slice(0, 8),
          handle: m.handle || m.memberId,
          description: m.description || '',
          model: normalizeModel(m.model) || { provider: '', model: '' },
        });
      } else {
        members.delete(m.memberId);
      }
    }
  }
  // Fill workspace labels discovered after member creation
  const list = [...members.values()].map((m) => ({
    ...m,
    workspaceName: wsLabels.has(m.workspaceId) ? [...wsLabels.get(m.workspaceId)].sort().join(', ') : (m.workspaceName || m.workspaceId.slice(0, 8)),
  }));
  list.sort((a, b) => a.handle.localeCompare(b.handle));
  return list;
}

export function chooseAutoPreset(store, quotas, providersState, now = Date.now()) {
  const candidates = [...(store.presets || [])]
    .filter((p) => Array.isArray(p.requiresHealthy) && p.requiresHealthy.length > 0)
    .sort((a, b) => Number(a.autoOrder ?? 999) - Number(b.autoOrder ?? 999));

  const isHealthy = (prov) => {
    const rec = providersState?.[prov];
    if (rec && rec.cooldownUntil && rec.cooldownUntil > now) return false;
    if (quotas?.providerExhausted?.[prov]) return false;
    return true;
  };

  for (const preset of candidates) {
    if (preset.requiresHealthy.every(isHealthy)) return preset;
  }
  return null;
}

export async function applyMemberChanges(ctx, allMembers, changes, store, label) {
  const teamSvc = typeof ctx.get === 'function' ? ctx.get('agentTeam') : ctx.agentTeam;
  if (!teamSvc || typeof teamSvc.updateMember !== 'function') {
    throw new Error('agentTeam host service unavailable (updateMember not found)');
  }
  if (changes.length === 0) {
    return { ok: true, changed: 0, errors: [] };
  }
  // Snapshot all current members for 1-click rollback before applying
  store.lastSnapshot = {
    savedAt: new Date().toISOString(),
    label,
    members: allMembers.map((m) => ({ memberId: m.memberId, workspaceId: m.workspaceId, handle: m.handle, model: m.model })),
  };
  let changed = 0;
  const errors = [];
  for (const c of changes) {
    try {
      await teamSvc.updateMember({
        requestId: `pf-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        workspaceId: c.workspaceId,
        memberId: c.memberId,
        model: c.to,
      });
      changed++;
    } catch (e) {
      errors.push({ handle: c.handle, error: String(e?.message || e).slice(0, 140) });
    }
  }
  savePresetsStore(store);
  return { ok: errors.length === 0, changed, errors, totalRequested: changes.length };
}
