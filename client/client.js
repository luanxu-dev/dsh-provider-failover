window.__ModuleLoader__.load({
  id: 'dsh-provider-failover',
  factory: (require) => {
    const exports = {};
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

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

    function Card({ title, badge, badgeColor, children }) {
      return h('div', {
        style: {
          border: '1px solid var(--dsw-alias-border-default, rgba(148,163,184,0.28))',
          borderRadius: '12px',
          padding: '14px',
          background: 'var(--dsw-alias-bg-elevated, #ffffff)',
          minWidth: 0,
        },
      },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 700, color: 'var(--dsw-alias-fg-primary, #0f172a)' } }, title),
          badge ? h('span', {
            style: {
              fontSize: '11px',
              fontWeight: 600,
              padding: '2px 8px',
              borderRadius: '999px',
              color: '#fff',
              background: badgeColor || '#64748b',
            },
          }, badge) : null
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

    function QuotaMainPanel() {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');

      const load = useCallback(async (force = false) => {
        setLoading(true);
        setError('');
        try {
          const res = await fetch(`/api/provider-failover/status${force ? '?refresh=1' : ''}`, { credentials: 'same-origin' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          if (!json?.ok) throw new Error(json?.error || 'load failed');
          setData(json);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setLoading(false);
        }
      }, []);

      const clearCooldown = useCallback(async (provider) => {
        try {
          const res = await fetch('/api/provider-failover/clear-cooldown', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(provider ? { provider } : {}),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          if (json?.ok) setData(json);
        } catch (e) {
          setError(String(e?.message || e));
        }
      }, []);

      useEffect(() => {
        load(false);
        const id = setInterval(() => load(false), 60_000);
        return () => clearInterval(id);
      }, [load]);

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
        // Header
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' } },
          h('div', null,
            h('div', { style: { fontSize: '18px', fontWeight: 700 } }, '统一额度与自动回退池'),
            h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-fg-secondary, #64748b)', marginTop: '4px' } },
              pick
                ? `当前自动首选：${pick.label} (${pick.provider}/${pick.model}) · 更新于 ${q.probedAt ? new Date(q.probedAt).toLocaleTimeString() : '-'}`
                : '正在探测可用线路…'
            )
          ),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { style: btnStyle, onClick: () => load(true), disabled: loading }, loading ? '刷新中…' : '刷新额度'),
            h('button', { style: btnStyle, onClick: () => clearCooldown(null) }, '清除全部冷却')
          )
        ),

        error ? h('div', { style: { padding: '10px 12px', marginBottom: '12px', borderRadius: '8px', background: '#fef2f2', color: '#b91c1c', fontSize: '13px' } }, error) : null,

        // 3 quota cards
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px', marginBottom: '16px' } },
          // CommandCode GOAT
          h(Card, {
            title: 'CommandCode GOAT',
            badge: q.providerExhausted?.commandcode ? '已耗尽' : `${cc.filter((a) => a.ok && !a.exhausted).length}/${cc.length} 可用`,
            badgeColor: q.providerExhausted?.commandcode ? '#dc2626' : '#16a34a',
          },
            cc.length === 0 ? h('div', { style: { fontSize: '12px', color: '#94a3b8' } }, '未检测到账号') :
            cc.map((a, idx) => h('div', {
              key: idx,
              style: { paddingTop: idx ? '10px' : 0, marginTop: idx ? '10px' : 0, borderTop: idx ? '1px dashed rgba(148,163,184,0.3)' : 'none' },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600 } },
                h('span', null, a.label),
                a.ok ? h('span', { style: { fontSize: '12px', color: '#475569' } }, `月余 $${a.monthlyCredits ?? '-'}`) : h('span', { style: { fontSize: '12px', color: '#dc2626' } }, a.error || '异常')
              ),
              a.ok ? h(Bar, { pct: a.fiveHourPct, label: '5 小时窗口', right: `$${a.fiveHourUsed} / $${a.fiveHourCap} (${a.fiveHourPct ?? 0}%)` }) : null,
              a.ok ? h(Bar, { pct: a.weeklyPct, label: '周窗口', right: `$${a.weeklyUsed} / $${a.weeklyCap} (${a.weeklyPct ?? 0}%)` }) : null
            ))
          ),

          // OpenCode Go
          h(Card, {
            title: 'OpenCode Go',
            badge: q.providerExhausted?.['dsh-opencode-go'] ? '全部已满' : `${oc.filter((a) => a.ok && !a.exhausted).length}/${oc.length} 可用`,
            badgeColor: q.providerExhausted?.['dsh-opencode-go'] ? '#dc2626' : '#16a34a',
          },
            oc.length === 0 ? h('div', { style: { fontSize: '12px', color: '#94a3b8' } }, '未检测到账号') :
            oc.map((a, idx) => h('div', {
              key: idx,
              style: { paddingTop: idx ? '10px' : 0, marginTop: idx ? '10px' : 0, borderTop: idx ? '1px dashed rgba(148,163,184,0.3)' : 'none' },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600 } },
                h('span', null, a.label),
                a.ok ? h('span', { style: { fontSize: '11px', color: '#64748b' } }, `周重置 ${fmtReset(a.weeklyResetAt)}`) : h('span', { style: { fontSize: '12px', color: '#dc2626' } }, a.error || '异常')
              ),
              a.ok ? h(Bar, { pct: a.fiveHourPct, label: '5 小时', right: `${a.fiveHourPct ?? '-'}%` }) : null,
              a.ok ? h(Bar, { pct: a.weeklyPct, label: '周额度', right: `${a.weeklyPct ?? '-'}%` }) : null,
              a.ok ? h(Bar, { pct: a.monthlyPct, label: '月额度', right: `${a.monthlyPct ?? '-'}%` }) : null
            ))
          ),

          // Antigravity Gemini
          h(Card, {
            title: 'Antigravity Gemini',
            badge: !agy.ok ? '探测失败' : (agy.exhausted ? '已耗尽' : '可用'),
            badgeColor: !agy.ok ? '#64748b' : (agy.exhausted ? '#dc2626' : (agy.geminiWeeklyRem != null && agy.geminiWeeklyRem < 20 ? '#d97706' : '#16a34a')),
          },
            !agy.ok ? h('div', { style: { fontSize: '12px', color: '#dc2626' } }, agy.error || '不可用') :
            h('div', null,
              h(Bar, { pct: agy.gemini5hRem, label: `Gemini 5h 剩余 (${fmtReset(agy.gemini5hResetAt)})`, right: `${agy.gemini5hRem ?? '-'}%`, isRemaining: true }),
              h(Bar, { pct: agy.geminiWeeklyRem, label: `Gemini 周剩余 (${fmtReset(agy.geminiWeeklyResetAt)})`, right: `${agy.geminiWeeklyRem ?? '-'}%`, isRemaining: true }),
              h(Bar, { pct: agy.thirdPartyWeeklyRem, label: '3p 周剩余', right: `${agy.thirdPartyWeeklyRem ?? '-'}%`, isRemaining: true })
            )
          )
        ),

        // Failover pool status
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

        // Recent switch events
        h('div', { style: { marginTop: '14px' } },
          h(Card, { title: '最近自动切换记录' },
            (data?.recentEvents || []).length === 0
              ? h('div', { style: { fontSize: '12px', color: '#64748b' } }, '暂无切换记录（新会话和报错回退会自动记在这里）')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', fontFamily: 'ui-monospace, SFMono-Regular, monospace' } },
                  (data.recentEvents || []).map((ev, i) => h('div', { key: i, style: { color: 'var(--dsw-alias-fg-secondary, #334155)' } },
                    `${new Date(ev.at).toLocaleTimeString()} [${ev.kind}] ${ev.from} -> ${ev.to || '-'} (${ev.reason || ''})`
                  ))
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
