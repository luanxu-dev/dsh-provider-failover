# dsh-provider-failover

Zero-dependency local plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) providing:

- **Bidirectional multi-provider failover** across **CommandCode GOAT**, **OpenCode Go**, and **Antigravity Gemini** (no dead-end tail — any healthy provider can cover any cooled-down or exhausted one).
- **Live quota-aware auto-selection**: new chats automatically pick the highest-priority healthy provider so you don't manually juggle accounts or models.
- **Unified sidebar Quota panel (`额度`)**: view CommandCode (`5h` / `weekly` / `monthlyCredits`), OpenCode Go (`5h` / `weekly` / `monthly`), and Antigravity Gemini (`5h` / `weekly` / `3p`) in one place alongside pool cooldowns and recent failover events.
- **Account-pool-style graded cooldowns**:
  - `401 / 403` → `auth_failed` (24h cooldown)
  - `402` / monthly quota / billing → 24h cooldown
  - weekly quota → 6h cooldown
  - `429` / rolling / 5h limit → 30m cooldown (honors `Retry-After`, clamped `30s–2h`)
  - `5xx` / timeout → 2m cooldown after 2 consecutive failures
  - **Context overflow is never failed over** (leaves compaction to handle it).
- **Sticky session affinity**: preserves prefix cache hit rate while the pinned provider stays healthy.
- **Team Model Presets & Batch Operations (`v0.3.0`)**: manage every role's model from the **「团队方案 & 批量操作」** tab inside the sidebar `额度` panel:
  - Built-in & custom presets (e.g. primary `GOAT + Helium`, `Helium` expired → all `GOAT`, `GOAT` expired → `OpenCode Go + Helium`, both expired → all `Helium`).
  - Save the current team layout as a custom preset, preview diffs before applying, and **1-click rollback** via automatic pre-apply snapshots.
  - Optional **auto-switch** watcher (disabled by default; checks every 60s with configurable cooldown).
  - **Batch operations**: checkbox table with search, workspace filter, quick-select buttons (PM / Builder / Reviewer & Architect / by current provider), preview diff, and bulk update through DSH's native `agentTeam.updateMember` host API.
- **Read-only tool & authenticated API**:
  - Tool: `provider_failover_status`
  - Failover API: `GET /api/provider-failover/status` (`?refresh=1`), `POST /api/provider-failover/clear-cooldown`
  - Team API: `GET /api/provider-failover/team`, `POST /api/provider-failover/team/{preview,apply-preset,batch-update,rollback,save-preset,delete-preset,auto-switch}`

> Inspired by `account-pool.ts` style cooldown/auth-failed designs and DSH's native `agent/pre-step`, `agent/request-error`, and `agent/request` hooks.

## Install

```bash
git clone https://github.com/luanxu-dev/dsh-provider-failover.git
dsh plugin --profile web add link:$(pwd)/dsh-provider-failover
```

Restart `dsh-web` after adding the plugin.

## Configuration

Edit the `provider-failover` entry in `cordis.patch.yml` (default shipped in this repo):

```yaml
- id: provider-failover
  name: dsh-provider-failover
  config:
    enabled: true
    transientFailureThreshold: 2
    stickyAffinity: true
    autoSelectDefault: true
    pool:
      - provider: commandcode
        model: deepseek/deepseek-v4.1-flash
        reasoningEffort: high
        label: CommandCode GOAT
      - provider: dsh-opencode-go
        model: deepseek-v4.1-flash
        reasoningEffort: high
        label: OpenCode Go
      - provider: antigravity-helium
        model: gemini-helium-high
        label: Antigravity Gemini Helium
```

## Security

- Credentials are read strictly in-memory from `$DSH_HOME/.credentials.yaml` (or environment variables) solely for read-only quota probing.
- API keys are never written to `state.json`, never logged, and never returned to the browser.
- Runtime state is stored at `~/.local/state/dsh-provider-failover/state.json` and `team-presets.json` (`0600`, both gitignored).
- HTTP endpoints require DSH auth (`auth: 'required'`).

## 中文简介

零依赖 DSH 本地插件，提供：
1. **双向多源自动回退**（CommandCode GOAT ↔ OpenCode Go ↔ Antigravity Gemini），遇 `401/403`/`402`/周月限额/`429` 分级冷却，同回合自动切下一家重试；**永不对上下文超限回退**。
2. **新对话实时配额自动首选**（`autoSelectDefault: true`）+ **`sticky` 保缓存**，不用手动在多个账号/模型间切换。
3. **统一「额度」侧边栏面板**：一屏查看 CommandCode（2+ 号）、OpenCode Go（多号）、Antigravity Gemini 的实时额度、冷却状态和最近切换记录。
4. **团队方案 & 批量操作（`v0.3.0`）**：一键在预设组合间切换全队角色模型（如主力 GOAT+Helium、Helium 到期全量 GOAT、GOAT 到期 OpenCode Go+Helium、两家全到期全量 Helium），支持**保存当前布局为新方案**、**变更预览**、**一键回滚**、**可选自动切换（默认关闭）**，以及按角色/工作区/当前模型快速筛选勾选用以**批量修改**。

## License

MIT
