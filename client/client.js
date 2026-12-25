window.__ModuleLoader__.load({
  id: 'dsh-provider-failover',
  factory: (require) => {
    const exports = {};
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo } = React;

    const PANEL_ID = 'provider-failover-quota';

    function pctColor(pct, isRemaining = false) {
      if (pct == null) return '#94a3b8';
      const used = isRemaining ? 100 - pct : pct;
      if (used >= 95) return '#dc2626';
      if (used >= 80) return '#d97706';
      return '#16a34a';
    }

    function fmtReset(val) {
      if (!val) return '-';
      const d = typeof val === 'number' ? new Date(val > 1e12 ? val : val * 1000) : new Date(val);
      if (Number.isNaN(d.getTime())) return '-';
      const diffMs = d.getTime() - Date.now();
      if (diffMs <= 0) return '已重置';
      const hrs = diffMs / 3600000;
      if (hrs < 48) return `${hrs.toFixed(1)}h 后`;
      return `${(hrs / 24).toFixed(1)}d 后`;
    }

    function fmtSec(sec) {
      if (!sec || sec <= 0) return '-';
      if (sec < 60) return `${sec}s`;
      if (sec < 3600) return `${Math.round(sec / 60)}m`;
      return `${(sec / 3600).toFixed(1)}h`;
    }

    function fmtModel(m) {
      if (!m || !m.provider) return '-';
      return `${m.provider}/${m.model}${m.reasoningEffort ? ` (${m.reasoningEffort})` : ''}`;
    }

    const btnStyle = {
      padding: '6px 12px',
      fontSize: '12px',
      fontWeight: 600,
      borderRadius: '8px',
      border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.4))',
      background: 'var(--dsw-alias-bg-elevated, #fff)',
      color: 'var(--dsw-alias-fg-primary, #0f172a)',
      cursor: 'pointer',
    };

    const primaryBtn = { ...btnStyle, background: '#2563eb', color: '#fff', borderColor: '#2563eb' };
    const dangerBtn = { ...btnStyle, color: '#b91c1c', borderColor: 'rgba(220,38,38,0.35)' };

    function Bar({ pct, label, right, isRemaining = false }) {
      const fill = pct == null ? 0 : Math.max(0, Math.min(100, pct));
      const color = pctColor(pct, isRemaining);
      return h('div', { style: { marginTop: '6px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--dsw-alias-fg-secondary, #475569)', marginBottom: '3px' } },
          h('span', null, label),
          h('span', { style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600, color } }, right)
        ),
        h('div', { style: { height: '6px', borderRadius: '999px', background: 'rgba(148,163,184,0.22)', overflow: 'hidden' } },
          h('div', { style: { width: `${fill}%`, height: '100%', borderRadius: '999px', background: color, transition: 'width 0.2s ease' } })
        )
      );
    }

    function Card({ title, badge, badgeColor, extra, children }) {
      return h('div', {
        style: {
          border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.28))',
          borderRadius: '12px',
          padding: '14px',
          background: 'var(--dsw-alias-bg-elevated, #ffffff)',
          minWidth: 0,
        },
      },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '10px', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: '14px', fontWeight: 700, color: 'var(--dsw-alias-fg-primary, #0f172a)' } }, title),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            extra || null,
            badge ? h('span', {
              style: { fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px', color: '#fff', background: badgeColor || '#64748b' },
            }, badge) : null
          )
        ),
        children
      );
    }

    function SidebarIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('path', { d: 'M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4' }),
        h('circle', { cx: 12, cy: 12, r: 4 })
      );
    }

    async function apiJson(url, opts = {}) {
      const res = await fetch(url, { credentials: 'same-origin', ...opts });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${res.status}`);
      return data;
    }

    function TeamTab() {
      const [team, setTeam] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState('');
      const [error, setError] = useState('');
      const [selected, setSelected] = useState(() => new Set());
      const [wsFilter, setWsFilter] = useState('');
      const [search, setSearch] = useState('');
      const [targetOption, setTargetOption] = useState('cc-v41f');
      const [customProv, setCustomProv] = useState('');
      const [customModel, setCustomModel] = useState('');
      const [customEffort, setCustomEffort] = useState('high');
      const [preview, setPreview] = useState(null);
      const [newPresetName, setNewPresetName] = useState('');
      const [newPresetDesc, setNewPresetDesc] = useState('');
      const [showImport, setShowImport] = useState(false);
      const [importJson, setImportJson] = useState('');

      const loadTeam = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
          const d = await apiJson('/api/provider-failover/team');
          setTeam(d);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => { loadTeam(); }, [loadTeam]);

      const members = team?.members || [];
      const workspaces = useMemo(() => {
        const s = new Set(members.map((m) => m.workspaceName).filter(Boolean));
        return [...s].sort();
      }, [members]);

      const filteredMembers = useMemo(() => {
        const q = search.trim().toLowerCase();
        return members.filter((m) => {
          if (wsFilter && m.workspaceName !== wsFilter) return false;
          if (q && !m.handle.toLowerCase().includes(q) && !m.workspaceName.toLowerCase().includes(q) && !m.model.provider.toLowerCase().includes(q)) return false;
          return true;
        });
      }, [members, wsFilter, search]);

      const selectBy = (fn) => {
        setSelected(new Set(members.filter(fn).map((m) => m.memberId)));
      };

      const toggleOne = (id) => {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id); else next.add(id);
        setSelected(next);
      };

      const resolvedTarget = () => {
        if (targetOption === '__custom__') {
          if (!customProv.trim() || !customModel.trim()) return null;
          return { provider: customProv.trim(), model: customModel.trim(), ...(customEffort.trim() ? { reasoningEffort: customEffort.trim() } : {}) };
        }
        return (team?.modelOptions || []).find((o) => o.id === targetOption)?.model || null;
      };

      const runPreviewPreset = async (preset) => {
        setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/team/preview', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ presetId: preset.id }),
          });
          setPreview({ title: `预览方案：${preset.name}`, mode: 'preset', presetId: preset.id, changes: d.changes || [] });
        } catch (e) { setError(String(e?.message || e)); }
      };

      const runApplyPreset = async (presetId, presetName) => {
        setBusy(true); setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/team/apply-preset', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ presetId }),
          });
          setPreview(null);
          setNotice(`已应用方案「${presetName}」：更新 ${d.changed}/${d.totalRequested ?? d.changed} 人${d.errors?.length ? `（失败 ${d.errors.length}）` : ''}`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runPreviewBatch = async () => {
        const model = resolvedTarget();
        if (selected.size === 0 || !model) { setError('请先勾选成员并选择目标模型'); return; }
        setError(''); setNotice('');
        try {
          const ids = [...selected];
          const d = await apiJson('/api/provider-failover/team/preview', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ memberIds: ids, model }),
          });
          setPreview({ title: `预览批量切换 -> ${fmtModel(model)}`, mode: 'batch', memberIds: ids, model, changes: d.changes || [] });
        } catch (e) { setError(String(e?.message || e)); }
      };

      const runBatchUpdate = async (memberIds, model) => {
        setBusy(true); setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/team/batch-update', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ memberIds, model }),
          });
          setPreview(null);
          setNotice(`批量切换完成：更新 ${d.changed}/${d.totalRequested ?? d.changed} 人${d.errors?.length ? `（失败 ${d.errors.length}）` : ''}`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runRollback = async () => {
        setBusy(true); setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/team/rollback', { method: 'POST' });
          setNotice(`已回退到上次快照：恢复 ${d.changed} 人`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runSaveSnapshot = async (overridePreset) => {
        const nm = (overridePreset?.name || newPresetName).trim();
        if (!nm) { setError('请先输入新 Profile 名称'); return; }
        setBusy(true); setError(''); setNotice('');
        try {
          await apiJson('/api/provider-failover/team/save-preset', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: overridePreset?.id,
              name: nm,
              description: (overridePreset?.description || newPresetDesc).trim() || `基于 ${members.length} 名成员当前分布保存的 Profile`,
              snapshotCurrent: true,
            }),
          });
          if (!overridePreset) { setNewPresetName(''); setNewPresetDesc(''); }
          setNotice(overridePreset ? `已用当前分布覆盖 Profile「${nm}」` : `已保存当前分布为新 Profile「${nm}」`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runExportProfile = () => {
        const payload = { exportedAt: new Date().toISOString(), presets: team?.presets || [], members: members.map((m) => ({ handle: m.handle, model: m.model })) };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `dsh-team-profiles-${new Date().toISOString().slice(0, 10)}.json`; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice('已导出团队 Profile JSON');
      };

      const runImportProfile = async () => {
        setError(''); setNotice('');
        try {
          const parsed = JSON.parse(importJson);
          const list = Array.isArray(parsed?.presets) ? parsed.presets : (parsed?.name && parsed?.rules ? [parsed] : []);
          if (list.length === 0) throw new Error('JSON 中未找到有效的 presets 或单个 Profile');
          let count = 0;
          for (const p of list) {
            if (p.builtin) continue;
            await apiJson('/api/provider-failover/team/save-preset', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: p.id, name: p.name, description: p.description, rules: p.rules, requiresHealthy: p.requiresHealthy }),
            });
            count++;
          }
          setShowImport(false); setImportJson('');
          setNotice(`已导入 ${count} 个自定义 Profile`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
      };

      const runDeletePreset = async (presetId) => {
        setBusy(true); setError(''); setNotice('');
        try {
          await apiJson('/api/provider-failover/team/delete-preset', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ presetId }),
          });
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const toggleAutoSwitch = async () => {
        const nextVal = !team?.autoSwitch?.enabled;
        try {
          await apiJson('/api/provider-failover/team/auto-switch', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: nextVal }),
          });
          setNotice(nextVal ? '已开启：额度耗尽时自动切换团队方案' : '已关闭：仅手动切换');
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
      };

      const runSaveSelectedPartial = async () => {
        const model = resolvedTarget();
        if (selected.size === 0 || !model) { setError('请先勾选角色并选择目标模型'); return; }
        const nm = (newPresetName.trim() || window.prompt('输入局部设置名称（点击时仅改所选角色）', `仅设所选 ${selected.size} 人 → ${model.model}`) || '').trim();
        if (!nm) return;
        setBusy(true); setError(''); setNotice('');
        try {
          const pickedHandles = members.filter((m) => selected.has(m.memberId)).map((m) => `@${m.handle}`).join(', ');
          await apiJson('/api/provider-failover/team/save-preset', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: nm,
              description: `局部设置（仅修改 ${selected.size} 人：${pickedHandles.slice(0, 90)}${pickedHandles.length > 90 ? '…' : ''}）→ ${fmtModel(model)}`,
              snapshotCurrent: true,
              memberIds: [...selected],
              model,
              partial: true,
            }),
          });
          setNewPresetName('');
          setNotice(`已保存局部设置「${nm}」（点击时只修改这 ${selected.size} 个角色）`);
          await loadTeam();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const summary = team?.summary || {};
      const inputStyle = {
        padding: '6px 10px', fontSize: '12px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.4))',
        background: 'var(--dsw-alias-bg-elevated, #fff)', color: 'var(--dsw-alias-fg-primary, #0f172a)',
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        // Top summary + auto-switch controls
        h(Card, {
          title: `团队模型总览（共 ${members.length} 人）`,
          extra: h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: Boolean(team?.autoSwitch?.enabled), onChange: toggleAutoSwitch }),
              '按额度自动切方案'
            ),
            team?.lastSnapshot ? h('button', { style: btnStyle, disabled: busy, onClick: runRollback }, `回退上次 (${team.lastSnapshot.label})`) : null,
            h('button', { style: btnStyle, disabled: loading, onClick: loadTeam }, loading ? '加载中…' : '刷新成员')
          ),
        },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' } },
            Object.entries(summary).map(([k, n]) => h('span', {
              key: k,
              style: { fontSize: '12px', padding: '4px 10px', borderRadius: '999px', background: 'rgba(37,99,235,0.1)', color: '#1d4ed8', fontWeight: 600 },
            }, `${k} · ${n} 人`))
          ),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
            h('input', { style: { ...inputStyle, width: '190px' }, placeholder: '新 Profile 名称', value: newPresetName, onChange: (e) => setNewPresetName(e.target.value) }),
            h('input', { style: { ...inputStyle, width: '220px' }, placeholder: '备注/说明（可选）', value: newPresetDesc, onChange: (e) => setNewPresetDesc(e.target.value) }),
            h('button', { style: primaryBtn, disabled: busy, onClick: () => runSaveSnapshot(null) }, '保存当前为 Profile'),
            h('button', { style: btnStyle, onClick: runExportProfile }, '导出 JSON'),
            h('button', { style: btnStyle, onClick: () => setShowImport(!showImport) }, showImport ? '收起导入' : '导入 JSON')
          ),
          showImport ? h('div', { style: { marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('textarea', {
              rows: 4,
              style: { ...inputStyle, width: '100%', boxSizing: 'border-box', fontFamily: 'ui-monospace, SFMono-Regular, monospace' },
              placeholder: '粘贴导出的 JSON Profile 内容…',
              value: importJson,
              onChange: (e) => setImportJson(e.target.value),
            }),
            h('div', null, h('button', { style: primaryBtn, disabled: busy, onClick: runImportProfile }, '确认导入'))
          ) : null
        ),

        error ? h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: '#fef2f2', color: '#b91c1c', fontSize: '13px' } }, error) : null,
        notice ? h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: '#f0fdf4', color: '#15803d', fontSize: '13px' } }, notice) : null,

        // Diff preview banner
        preview ? h(Card, {
          title: `${preview.title}（共 ${preview.changes.length} 人将变更）`,
          badge: preview.changes.length === 0 ? '无变化' : '待确认',
          badgeColor: preview.changes.length === 0 ? '#64748b' : '#2563eb',
          extra: h('div', { style: { display: 'flex', gap: '6px' } },
            preview.changes.length > 0 ? h('button', {
              style: primaryBtn,
              disabled: busy,
              onClick: () => preview.mode === 'preset' ? runApplyPreset(preview.presetId, preview.title) : runBatchUpdate(preview.memberIds, preview.model),
            }, busy ? '执行中…' : '确认一键执行') : null,
            h('button', { style: btnStyle, onClick: () => setPreview(null) }, '取消')
          ),
        },
          preview.changes.length === 0
            ? h('div', { style: { fontSize: '12px', color: '#64748b' } }, '所选成员当前已经是目标配置，无需变更。')
            : h('div', { style: { maxHeight: '180px', overflowY: 'auto', fontSize: '12px', fontFamily: 'ui-monospace, SFMono-Regular, monospace' } },
                preview.changes.map((c) => h('div', { key: c.memberId, style: { padding: '2px 0' } },
                  `@${c.handle} (${c.workspaceName}): ${fmtModel(c.from)}  →  ${fmtModel(c.to)}`
                ))
              )
        ) : null,

        // Presets grid
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' } },
          (team?.presets || []).map((p) => h(Card, {
            key: p.id,
            title: p.name,
            badge: p.partial ? '局部设置（仅匹配角色）' : (team?.autoSwitch?.activePresetId === p.id ? '当前激活' : (p.builtin ? '内置' : '自定义')),
            badgeColor: p.partial ? '#7c3aed' : (team?.autoSwitch?.activePresetId === p.id ? '#16a34a' : '#64748b'),
          },
            h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-fg-secondary, #475569)', marginBottom: '10px', lineHeight: 1.5 } }, p.description || ''),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
              h('button', { style: btnStyle, disabled: busy, onClick: () => runPreviewPreset(p) }, '预览变更'),
              h('button', { style: p.partial ? { ...primaryBtn, background: '#7c3aed', borderColor: '#7c3aed' } : primaryBtn, disabled: busy, onClick: () => runApplyPreset(p.id, p.name) }, p.partial ? '仅设置这些角色' : '一键应用'),
              !p.builtin ? h('button', { style: btnStyle, disabled: busy, onClick: () => runSaveSnapshot(p) }, '覆盖保存') : null,
              !p.builtin ? h('button', { style: dangerBtn, disabled: busy, onClick: () => runDeletePreset(p.id) }, '删除') : null
            )
          ))
        ),

        // Batch operations panel
        h(Card, { title: `批量操作（已勾选 ${selected.size} / ${members.length} 人）` },
          // Quick select row
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' } },
            h('button', { style: btnStyle, onClick: () => setSelected(new Set(filteredMembers.map((m) => m.memberId))) }, '全选当前'),
            h('button', { style: btnStyle, onClick: () => setSelected(new Set()) }, '清空'),
            h('button', { style: { ...btnStyle, borderColor: '#7c3aed', color: '#6d28d9' }, onClick: () => selectBy((m) => m.handle === 'chief' || /-(strategist|architect|analyst|planner|director)/.test(m.handle)) }, '仅选顶级大脑'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.handle.endsWith('-pm')) }, '仅选 PM'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.handle.includes('builder')) }, '仅选 Builder'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.handle.includes('reviewer')) }, '仅选审查'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.model.provider === 'antigravity-carbon') }, '在 Carbon'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.model.provider === 'dsh-opencode-go') }, '在 OpenCode Go'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.model.provider === 'antigravity-helium') }, '在 Helium'),
            h('button', { style: btnStyle, onClick: () => selectBy((m) => m.model.provider === 'commandcode') }, '在 CommandCode')
          ),
          // Filter + target model bar
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '12px' } },
            h('select', { style: inputStyle, value: wsFilter, onChange: (e) => setWsFilter(e.target.value) },
              h('option', { value: '' }, '全部工作区'),
              workspaces.map((w) => h('option', { key: w, value: w }, w))
            ),
            h('input', { style: { ...inputStyle, width: '160px' }, placeholder: '搜索角色/项目', value: search, onChange: (e) => setSearch(e.target.value) }),
            h('select', { style: inputStyle, value: targetOption, onChange: (e) => setTargetOption(e.target.value) },
              (team?.modelOptions || []).map((o) => h('option', { key: o.id, value: o.id }, o.label)),
              h('option', { value: '__custom__' }, '自定义 provider/model…')
            ),
            targetOption === '__custom__' ? h('input', { style: { ...inputStyle, width: '140px' }, placeholder: 'provider', value: customProv, onChange: (e) => setCustomProv(e.target.value) }) : null,
            targetOption === '__custom__' ? h('input', { style: { ...inputStyle, width: '200px' }, placeholder: 'model', value: customModel, onChange: (e) => setCustomModel(e.target.value) }) : null,
            targetOption === '__custom__' ? h('input', { style: { ...inputStyle, width: '80px' }, placeholder: 'effort', value: customEffort, onChange: (e) => setCustomEffort(e.target.value) }) : null,
            h('button', { style: primaryBtn, disabled: busy || selected.size === 0, onClick: runPreviewBatch }, `批量切换所选 (${selected.size})`),
            h('button', { style: { ...btnStyle, borderColor: '#7c3aed', color: '#6d28d9' }, disabled: busy || selected.size === 0, onClick: runSaveSelectedPartial }, `存为局部设置 (${selected.size})`)
          ),
          // Member table
          h('div', { style: { maxHeight: '340px', overflowY: 'auto', border: '1px solid rgba(148,163,184,0.2)', borderRadius: '8px' } },
            filteredMembers.map((m) => h('label', {
              key: m.memberId,
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                padding: '7px 10px', fontSize: '12px', cursor: 'pointer',
                borderBottom: '1px solid rgba(148,163,184,0.12)',
                background: selected.has(m.memberId) ? 'rgba(37,99,235,0.06)' : 'transparent',
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                h('input', { type: 'checkbox', checked: selected.has(m.memberId), onChange: () => toggleOne(m.memberId) }),
                h('strong', null, `@${m.handle}`),
                h('span', { style: { color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.workspaceName)
              ),
              h('span', { style: { fontFamily: 'ui-monospace, SFMono-Regular, monospace', fontSize: '11px', color: 'var(--dsw-alias-fg-secondary, #475569)', whiteSpace: 'nowrap' } }, fmtModel(m.model))
            ))
          )
        )
      );
    }

    function AccountCard({ acc, provider, onChanged }) {
      const [label, setLabel] = useState(acc.label || '');
      const [enabled, setEnabled] = useState(acc.enabled !== false);
      const [apiKey, setApiKey] = useState(acc.apiKey || '');
      const [note, setNote] = useState(acc.note || '');
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState('');
      const [err, setErr] = useState('');
      const [testRes, setTestRes] = useState('');
      const [confirmDel, setConfirmDel] = useState(false);

      useEffect(() => {
        setLabel(acc.label || '');
        setEnabled(acc.enabled !== false);
        setApiKey(acc.apiKey || '');
        setNote(acc.note || '');
      }, [acc.apiKeyEnv, acc.label, acc.enabled, acc.apiKey, acc.note]);

      const inputStyle = {
        padding: '6px 10px', fontSize: '12px', borderRadius: '8px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.4))',
        background: 'var(--dsw-alias-bg-elevated, #fff)', color: 'var(--dsw-alias-fg-primary, #0f172a)',
      };

      const save = async () => {
        setBusy(true); setMsg(''); setErr('');
        try {
          const d = await apiJson('/api/provider-failover/accounts/save', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider, apiKeyEnv: acc.apiKeyEnv, label, enabled, apiKey, note }),
          });
          const parts = ['已保存'];
          if (d.keyUpdated) parts.push(d.hotReloaded ? 'Key 已热更新' : 'Key 已写入文件');
          if (d.restartRecommended) parts.push('名称/启停变更需重启 dsh-web 生效');
          setMsg(parts.join(' · '));
          onChanged?.();
        } catch (e) { setErr(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const test = async () => {
        setBusy(true); setTestRes(''); setErr('');
        try {
          const d = await apiJson('/api/provider-failover/accounts/test', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider, apiKeyEnv: acc.apiKeyEnv, apiKey }),
          });
          if (!d.ok) setTestRes(`失败：${d.error || '未知错误'}`);
          else if (provider === 'commandcode') setTestRes(`可用 · 5h $${d.fiveHourUsed}/$${d.fiveHourCap} (${d.fiveHourPct ?? 0}%) · 周 $${d.weeklyUsed}/$${d.weeklyCap} (${d.weeklyPct ?? 0}%) · 月余 $${d.monthlyCredits ?? '-'}`);
          else setTestRes(`可用 · 5h ${d.fiveHourPct ?? '-'}% · 周 ${d.weeklyPct ?? '-'}% · 月 ${d.monthlyPct ?? '-'}%${d.exhausted ? '（已达上限）' : ''}`);
        } catch (e) { setErr(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const del = async (deleteKey) => {
        setBusy(true); setErr(''); setMsg('');
        try {
          await apiJson('/api/provider-failover/accounts/delete', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider, apiKeyEnv: acc.apiKeyEnv, deleteKey }),
          });
          setConfirmDel(false);
          onChanged?.();
        } catch (e) { setErr(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const copyKey = () => {
        if (!apiKey) return;
        navigator.clipboard?.writeText(apiKey).then(() => setMsg('已复制 Key')).catch(() => setErr('复制失败'));
      };

      return h(Card, {
        title: label || acc.apiKeyEnv,
        badge: acc.isPrimary ? '主账号' : (enabled ? '启用' : '已停用'),
        badgeColor: acc.isPrimary ? '#2563eb' : (enabled ? '#16a34a' : '#64748b'),
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
            h('label', { style: { fontSize: '12px', display: 'flex', alignItems: 'center', gap: '6px' } },
              '名称',
              h('input', { style: { ...inputStyle, width: '180px' }, value: label, disabled: acc.isPrimary, onChange: (e) => setLabel(e.target.value) })
            ),
            h('label', { style: { fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: acc.isPrimary ? 'default' : 'pointer' } },
              h('input', { type: 'checkbox', checked: enabled, disabled: acc.isPrimary, onChange: (e) => setEnabled(e.target.checked) }),
              '启用'
            ),
            h('span', { style: { fontSize: '11px', fontFamily: 'ui-monospace, SFMono-Regular, monospace', color: '#64748b', wordBreak: 'break-all' } }, acc.apiKeyEnv)
          ),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', minWidth: '52px', color: 'var(--dsw-alias-fg-secondary, #475569)' } }, 'API Key'),
            h('input', {
              type: 'text',
              spellCheck: false,
              autoComplete: 'off',
              style: { ...inputStyle, flex: '1 1 260px', fontFamily: 'ui-monospace, SFMono-Regular, monospace' },
              value: apiKey,
              placeholder: '粘贴明文 API Key',
              onChange: (e) => setApiKey(e.target.value),
            }),
            h('button', { style: btnStyle, type: 'button', onClick: copyKey }, '复制')
          ),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'flex-start', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', minWidth: '52px', paddingTop: '6px', color: 'var(--dsw-alias-fg-secondary, #475569)' } }, '备注'),
            h('textarea', {
              rows: 2,
              style: { ...inputStyle, flex: '1 1 260px', resize: 'vertical' },
              value: note,
              placeholder: '例如：到期时间 / 所属邮箱 / 月额度说明 / 用途备注',
              onChange: (e) => setNote(e.target.value),
            })
          ),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
            h('button', { style: primaryBtn, disabled: busy, onClick: save }, busy ? '处理中…' : '保存'),
            h('button', { style: btnStyle, disabled: busy, onClick: test }, '测活/查额度'),
            !acc.isPrimary && !confirmDel ? h('button', { style: dangerBtn, disabled: busy, onClick: () => setConfirmDel(true) }, '删除') : null,
            confirmDel ? h('span', { style: { display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12px' } },
              '确认删除？',
              h('button', { style: dangerBtn, disabled: busy, onClick: () => del(false) }, '仅删配置'),
              h('button', { style: { ...dangerBtn, background: '#dc2626', color: '#fff' }, disabled: busy, onClick: () => del(true) }, '连 Key 一起删'),
              h('button', { style: btnStyle, onClick: () => setConfirmDel(false) }, '取消')
            ) : null
          ),
          testRes ? h('div', { style: { fontSize: '12px', color: testRes.startsWith('可用') ? '#15803d' : '#b91c1c', fontFamily: 'ui-monospace, SFMono-Regular, monospace' } }, testRes) : null,
          msg ? h('div', { style: { fontSize: '12px', color: '#15803d' } }, msg) : null,
          err ? h('div', { style: { fontSize: '12px', color: '#b91c1c' } }, err) : null
        )
      );
    }

    function AccountsTab({ onQuotaRefresh }) {
      const [data, setData] = useState(null);
      const [profiles, setProfiles] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [showAdd, setShowAdd] = useState(false);
      const [addProv, setAddProv] = useState('opencode-go');
      const [addLabel, setAddLabel] = useState('');
      const [addKey, setAddKey] = useState('');
      const [addNote, setAddNote] = useState('');
      const [addEnabled, setAddEnabled] = useState(true);
      const [profName, setProfName] = useState('');
      const [profNote, setProfNote] = useState('');
      const [busy, setBusy] = useState(false);

      const loadAll = useCallback(async () => {
        setLoading(true); setError('');
        try {
          const [a, p] = await Promise.all([
            apiJson('/api/provider-failover/accounts'),
            apiJson('/api/provider-failover/accounts/profiles'),
          ]);
          setData(a);
          setProfiles(p.profiles || []);
        } catch (e) { setError(String(e?.message || e)); }
        finally { setLoading(false); }
      }, []);

      useEffect(() => { loadAll(); }, [loadAll]);

      const inputStyle = {
        padding: '6px 10px', fontSize: '12px', borderRadius: '8px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.4))',
        background: 'var(--dsw-alias-bg-elevated, #fff)', color: 'var(--dsw-alias-fg-primary, #0f172a)',
      };

      const runAdd = async () => {
        if (!addLabel.trim() || !addKey.trim()) { setError('请填写账号名称和明文 API Key'); return; }
        setBusy(true); setError(''); setNotice('');
        try {
          await apiJson('/api/provider-failover/accounts/add', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: addProv, label: addLabel.trim(), apiKey: addKey.trim(), note: addNote.trim(), enabled: addEnabled }),
          });
          setAddLabel(''); setAddKey(''); setAddNote(''); setShowAdd(false);
          setNotice('已新增账号并写入凭据；重启 dsh-web 后即可参与路由。');
          await loadAll();
          onQuotaRefresh?.();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runSaveProfile = async (override) => {
        const nm = (override?.name || profName).trim();
        if (!nm) { setError('请输入要保存的 Profile 名称'); return; }
        setBusy(true); setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/accounts/profiles/save', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: override?.id, name: nm, note: override?.note ?? profNote.trim() }),
          });
          if (!override) { setProfName(''); setProfNote(''); }
          setNotice(d.overwritten ? `已覆盖保存账号 Profile「${nm}」` : `已保存账号 Profile「${nm}」（含当前明文 Key、启停与备注）`);
          await loadAll();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runApplyProfile = async (prof) => {
        setBusy(true); setError(''); setNotice('');
        try {
          const d = await apiJson('/api/provider-failover/accounts/profiles/apply', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: prof.id }),
          });
          setNotice(`已恢复账号 Profile「${prof.name}」（${d.updated} 个账号）${d.restartRecommended ? '，启停/名称变化需重启 dsh-web 生效' : '，Key 已热更新'}`);
          await loadAll();
          onQuotaRefresh?.();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const runDeleteProfile = async (id) => {
        setBusy(true); setError('');
        try {
          await apiJson('/api/provider-failover/accounts/profiles/delete', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
          });
          await loadAll();
        } catch (e) { setError(String(e?.message || e)); }
        finally { setBusy(false); }
      };

      const oc = data?.opencodeGo || [];
      const cc = data?.commandcode || [];

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
        h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: 'rgba(217,119,6,0.1)', color: '#92400e', fontSize: '12px', lineHeight: 1.5 } },
          `明文管理提示：此接口受 DSH 鉴权保护（no-store），仅在当前已登录会话中展示和修改明文 Key；修改 Key 会通过 credentials 服务热更新，新增/删除/启停变更需重启 dsh 生效。备注与账号 Profile 均仅保存在本地 0600 文件中，不进 git。${data?.patchPath ? `（当前配置文件：${data.patchPath}）` : ''}`
        ),
        error ? h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: '#fef2f2', color: '#b91c1c', fontSize: '13px' } }, error) : null,
        notice ? h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: '#f0fdf4', color: '#15803d', fontSize: '13px' } }, notice) : null,

        // Profiles bar
        h(Card, {
          title: `账号 Profile 快照（${profiles.length}）`,
          extra: h('div', { style: { display: 'flex', gap: '6px' } },
            h('button', { style: btnStyle, onClick: () => setShowAdd(!showAdd) }, showAdd ? '收起新增' : '+ 新增账号'),
            h('button', { style: btnStyle, disabled: loading, onClick: loadAll }, loading ? '加载中…' : '刷新')
          ),
        },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: profiles.length ? '10px' : 0 } },
            h('input', { style: { ...inputStyle, width: '180px' }, placeholder: 'Profile 名称（如 12月主力）', value: profName, onChange: (e) => setProfName(e.target.value) }),
            h('input', { style: { ...inputStyle, width: '220px' }, placeholder: '备注（可选）', value: profNote, onChange: (e) => setProfNote(e.target.value) }),
            h('button', { style: primaryBtn, disabled: busy, onClick: () => runSaveProfile(null) }, '保存当前账号 Profile')
          ),
          profiles.length > 0 ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '8px' } },
            profiles.map((p) => h('div', {
              key: p.id,
              style: { border: '1px solid rgba(148,163,184,0.28)', borderRadius: '8px', padding: '10px', fontSize: '12px' },
            },
              h('div', { style: { fontWeight: 700, marginBottom: '4px' } }, p.name),
              h('div', { style: { color: '#64748b', marginBottom: '4px' } }, `OC ${p.opencodeCount} · CC ${p.commandcodeCount}（启用 ${p.enabledCount}）`),
              p.note ? h('div', { style: { color: '#475569', marginBottom: '6px' } }, p.note) : null,
              h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                h('button', { style: primaryBtn, disabled: busy, onClick: () => runApplyProfile(p) }, '一键应用'),
                h('button', { style: btnStyle, disabled: busy, onClick: () => runSaveProfile(p) }, '覆盖保存'),
                h('button', { style: dangerBtn, disabled: busy, onClick: () => runDeleteProfile(p.id) }, '删除')
              )
            ))
          ) : null
        ),

        // Add account form
        showAdd ? h(Card, { title: '新增账号' },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
              h('select', { style: inputStyle, value: addProv, onChange: (e) => setAddProv(e.target.value) },
                h('option', { value: 'opencode-go' }, 'OpenCode Go'),
                h('option', { value: 'commandcode' }, 'CommandCode GOAT')
              ),
              h('input', { style: { ...inputStyle, width: '200px' }, placeholder: '账号名称/邮箱', value: addLabel, onChange: (e) => setAddLabel(e.target.value) }),
              h('label', { style: { fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('input', { type: 'checkbox', checked: addEnabled, onChange: (e) => setAddEnabled(e.target.checked) }),
                '立即启用'
              )
            ),
            h('input', { type: 'text', spellCheck: false, style: { ...inputStyle, fontFamily: 'ui-monospace, SFMono-Regular, monospace' }, placeholder: '明文 API Key', value: addKey, onChange: (e) => setAddKey(e.target.value) }),
            h('input', { style: inputStyle, placeholder: '备注（可选）', value: addNote, onChange: (e) => setAddNote(e.target.value) }),
            h('div', null, h('button', { style: primaryBtn, disabled: busy, onClick: runAdd }, '确认新增'))
          )
        ) : null,

        h('div', { style: { fontSize: '14px', fontWeight: 700, marginTop: '4px' } }, `OpenCode Go（共 ${oc.length} 个账号）`),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '12px' } },
          oc.map((acc) => h(AccountCard, { key: acc.apiKeyEnv, acc, provider: 'opencode-go', onChanged: () => { loadAll(); onQuotaRefresh?.(); } }))
        ),

        h('div', { style: { fontSize: '14px', fontWeight: 700, marginTop: '4px' } }, `CommandCode GOAT（共 ${cc.length} 个账号）`),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '12px' } },
          cc.map((acc) => h(AccountCard, { key: acc.apiKeyEnv, acc, provider: 'commandcode', onChanged: () => { loadAll(); onQuotaRefresh?.(); } }))
        )
      );
    }

    function QuotaMainPanel() {
      const [tab, setTab] = useState('quota');
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');

      const load = useCallback(async (force = false) => {
        setLoading(true);
        setError('');
        try {
          const json = await apiJson(`/api/provider-failover/status${force ? '?refresh=1' : ''}`);
          setData(json);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setLoading(false);
        }
      }, []);

      const clearCooldown = useCallback(async (provider) => {
        try {
          const json = await apiJson('/api/provider-failover/clear-cooldown', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(provider ? { provider } : {}),
          });
          setData(json);
        } catch (e) {
          setError(String(e?.message || e));
        }
      }, []);

      useEffect(() => {
        load(false);
        const id = setInterval(() => load(false), 60_000);
        return () => clearInterval(id);
      }, [load]);

      const q = data?.quotas || {};
      const cc = q.commandcode || [];
      const oc = q.opencodeGo || [];
      const agy = q.antigravity || {};
      const pick = data?.activePick;

      return h('div', {
        style: {
          padding: '20px',
          height: '100%',
          overflowY: 'auto',
          boxSizing: 'border-box',
          color: 'var(--dsw-alias-fg-primary, #0f172a)',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        },
      },
        // Header + Tabs
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' } },
          h('div', null,
            h('div', { style: { fontSize: '18px', fontWeight: 700 } }, '统一额度 · 自动回退 · 团队方案'),
            h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-fg-secondary, #64748b)', marginTop: '4px' } },
              pick ? `当前自动首选：${pick.label} (${pick.provider}/${pick.model})` : '正在探测可用线路…'
            )
          ),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('button', { style: tab === 'quota' ? primaryBtn : btnStyle, onClick: () => setTab('quota') }, '额度与回退'),
            h('button', { style: tab === 'team' ? primaryBtn : btnStyle, onClick: () => setTab('team') }, '团队方案 & 批量操作'),
            h('button', { style: tab === 'accounts' ? primaryBtn : btnStyle, onClick: () => setTab('accounts') }, '账号 & 密钥'),
            tab === 'quota' ? h('button', { style: btnStyle, onClick: () => load(true), disabled: loading }, loading ? '刷新中…' : '刷新额度') : null,
            tab === 'quota' ? h('button', { style: btnStyle, onClick: () => clearCooldown(null) }, '清除冷却') : null
          )
        ),

        tab === 'accounts' ? h(AccountsTab, { onQuotaRefresh: () => load(true) }) : tab === 'team' ? h(TeamTab) : h('div', null,
          error ? h('div', { style: { padding: '10px 12px', marginBottom: '12px', borderRadius: '8px', background: '#fef2f2', color: '#b91c1c', fontSize: '13px' } }, error) : null,

          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px', marginBottom: '16px' } },
            h(Card, {
              title: 'CommandCode GOAT',
              badge: cc.length === 0 ? '未配置' : (q.providerExhausted?.commandcode ? '已耗尽' : `${cc.filter((a) => a.enabled !== false && a.ok && !a.exhausted).length}/${cc.filter((a) => a.enabled !== false).length} 可用`),
              badgeColor: cc.length === 0 ? '#64748b' : (q.providerExhausted?.commandcode ? '#dc2626' : '#16a34a'),
            },
              cc.length === 0 ? h('div', { style: { fontSize: '12px', color: '#94a3b8' } }, '未检测到账号') :
              cc.map((a, idx) => h('div', {
                key: idx,
                style: { paddingTop: idx ? '10px' : 0, marginTop: idx ? '10px' : 0, borderTop: idx ? '1px dashed rgba(148,163,184,0.3)' : 'none', opacity: a.enabled === false ? 0.6 : 1 },
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600, gap: '6px' } },
                  h('span', null, a.label, a.enabled === false ? h('span', { style: { marginLeft: '6px', fontSize: '10px', padding: '1px 6px', borderRadius: '999px', background: '#94a3b8', color: '#fff' } }, '已停用') : null),
                  a.ok ? h('span', { style: { fontSize: '12px', color: '#475569' } }, `月余 $${a.monthlyCredits ?? '-'}`) : h('span', { style: { fontSize: '12px', color: '#dc2626' } }, a.error || '异常')
                ),
                a.note ? h('div', { style: { fontSize: '11px', color: '#64748b', marginTop: '2px' } }, `备注：${a.note}`) : null,
                a.ok ? h(Bar, { pct: a.fiveHourPct, label: '5 小时窗口', right: `$${a.fiveHourUsed} / $${a.fiveHourCap} (${a.fiveHourPct ?? 0}%)` }) : null,
                a.ok ? h(Bar, { pct: a.weeklyPct, label: '周窗口', right: `$${a.weeklyUsed} / $${a.weeklyCap} (${a.weeklyPct ?? 0}%)` }) : null
              ))
            ),

            h(Card, {
              title: 'OpenCode Go',
              badge: oc.length === 0 ? '未配置' : (q.providerExhausted?.['dsh-opencode-go'] ? '全部已满' : `${oc.filter((a) => a.enabled !== false && a.ok && !a.exhausted).length}/${oc.filter((a) => a.enabled !== false).length} 启用可用`),
              badgeColor: oc.length === 0 ? '#64748b' : (q.providerExhausted?.['dsh-opencode-go'] ? '#dc2626' : '#16a34a'),
            },
              oc.length === 0 ? h('div', { style: { fontSize: '12px', color: '#94a3b8' } }, '未检测到账号') :
              oc.map((a, idx) => h('div', {
                key: idx,
                style: { paddingTop: idx ? '10px' : 0, marginTop: idx ? '10px' : 0, borderTop: idx ? '1px dashed rgba(148,163,184,0.3)' : 'none', opacity: a.enabled === false ? 0.65 : 1 },
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600, gap: '6px' } },
                  h('span', null, a.label, a.enabled === false ? h('span', { style: { marginLeft: '6px', fontSize: '10px', padding: '1px 6px', borderRadius: '999px', background: '#94a3b8', color: '#fff' } }, '已停用') : null),
                  a.ok ? h('span', { style: { fontSize: '11px', color: '#64748b' } }, `周重置 ${fmtReset(a.weeklyResetAt)}`) : h('span', { style: { fontSize: '12px', color: '#dc2626' } }, a.error || '异常')
                ),
                a.note ? h('div', { style: { fontSize: '11px', color: '#64748b', marginTop: '2px' } }, `备注：${a.note}`) : null,
                a.ok ? h(Bar, { pct: a.fiveHourPct, label: '5 小时', right: `${a.fiveHourPct ?? '-'}%` }) : null,
                a.ok ? h(Bar, { pct: a.weeklyPct, label: '周额度', right: `${a.weeklyPct ?? '-'}%` }) : null,
                a.ok ? h(Bar, { pct: a.monthlyPct, label: '月额度', right: `${a.monthlyPct ?? '-'}%` }) : null
              ))
            ),

            h(Card, {
              title: 'Antigravity Gemini',
              badge: !agy.ok ? (agy.error === 'missing_bridge_token' ? '未接入（可选）' : '探测失败') : (agy.exhausted ? '已耗尽' : '可用'),
              badgeColor: !agy.ok ? '#64748b' : (agy.exhausted ? '#dc2626' : (agy.geminiWeeklyRem != null && agy.geminiWeeklyRem < 20 ? '#d97706' : '#16a34a')),
            },
              !agy.ok ? h('div', { style: { fontSize: '12px', color: agy.error === 'missing_bridge_token' ? '#64748b' : '#dc2626' } },
                agy.error === 'missing_bridge_token' ? '未检测到本地 Antigravity 额度桥接（可忽略，不影响其他两家）' : (agy.error || '不可用')
              ) :
              h('div', null,
                h(Bar, { pct: agy.gemini5hRem, label: `Gemini 5h 剩余 (${fmtReset(agy.gemini5hResetAt)})`, right: `${agy.gemini5hRem ?? '-'}%`, isRemaining: true }),
                h(Bar, { pct: agy.geminiWeeklyRem, label: `Gemini 周剩余 (${fmtReset(agy.geminiWeeklyResetAt)})`, right: `${agy.geminiWeeklyRem ?? '-'}%`, isRemaining: true }),
                h(Bar, { pct: agy.thirdPartyWeeklyRem, label: '3p 周剩余', right: `${agy.thirdPartyWeeklyRem ?? '-'}%`, isRemaining: true })
              )
            )
          ),

          h(Card, { title: '双向自动回退池状态（新对话自动选健康最高优）' },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              (data?.pool || []).map((p) => h('div', {
                key: p.provider,
                style: {
                  display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px',
                  padding: '8px 10px', borderRadius: '8px',
                  background: p.healthy ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.08)',
                  fontSize: '13px',
                },
              },
                h('div', null,
                  h('strong', null, `#${p.priority} ${p.label}`),
                  h('span', { style: { color: '#64748b', marginLeft: '8px', fontSize: '12px' } }, `${p.provider}/${p.model}`),
                  pick?.provider === p.provider ? h('span', { style: { marginLeft: '8px', fontSize: '11px', padding: '1px 6px', borderRadius: '999px', background: '#2563eb', color: '#fff' } }, '当前首选') : null
                ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' } },
                  h('span', { style: { color: p.healthy ? '#15803d' : '#b91c1c', fontWeight: 600 } },
                    p.healthy ? '健康' : `${p.cooldownReason || '冷却中'}${p.cooldownRemainingSec ? ` (${fmtSec(p.cooldownRemainingSec)})` : ''}`
                  ),
                  !p.healthy && p.cooldownRemainingSec > 0 ? h('button', { style: { ...btnStyle, padding: '2px 8px', fontSize: '11px' }, onClick: () => clearCooldown(p.provider) }, '清冷却') : null
                )
              ))
            )
          ),

          h('div', { style: { marginTop: '14px' } },
            h(Card, { title: '最近自动切换记录' },
              (data?.recentEvents || []).length === 0
                ? h('div', { style: { fontSize: '12px', color: '#64748b' } }, '暂无切换记录')
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', fontFamily: 'ui-monospace, SFMono-Regular, monospace' } },
                    (data.recentEvents || []).map((ev, i) => h('div', { key: i, style: { color: 'var(--dsw-alias-fg-secondary, #334155)' } },
                      `${new Date(ev.at).toLocaleTimeString()} [${ev.kind}] ${ev.from} -> ${ev.to || '-'} (${ev.reason || ''})`
                    ))
                  )
            )
          )
        )
      );
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 26,
          label: () => '额度',
        }, SidebarIcon)
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          priority: -90,
        }, QuotaMainPanel)
      );
    }

    exports.name = 'dsh-provider-failover';
    exports.inject = ['slots'];
    exports.apply = apply;
    return exports;
  },
});
