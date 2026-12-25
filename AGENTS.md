# AGENTS.md

This file provides shared project guidance for coding agents that load it. Read linked documents as needed. [Tripwires](#tripwires) cover constraints that are easy to break across subsystems.

## Commands

```bash
npm start          # launch the Electron widget (= npm run widget / npm run dev)
npm run hub        # start the Node hub on port 17321
npm run agent      # start the headless collector→hub agent
npm run agent:once # one-shot collect+post, then exit (useful for cron/launchd)
npm test           # run the node:test suite (node --test "tests/**/*.test.js")
npm run lint       # ESLint flat config (eslint.config.js)
npm run typecheck  # TypeScript and opt-in JavaScript checks (no emit)
npm run verify     # lint + typecheck + test (single local entry point)
```

Automated verification is `npm run verify`; CI uses Node 22 and 24, with a smaller [docs-only matrix](docs/testing.md#ci-selection-and-time-zone-tests). Chokidar 6 sets the minimum supported Node version to 22.22.0.

New shared JavaScript modules start with `// @ts-check`. Existing JavaScript files opt in with JSDoc when touched for a reason. Desktop main-process `.mts` modules use erasable TypeScript with explicit import extensions and no emit. Keep their dependency graphs synchronous for CommonJS callers. See [Testing](docs/testing.md#typescript-in-the-desktop-main-process).

To dry-run the agent without posting: `npm run agent:once -- --dry-run`.

## Where guidance lives

Start with the section for the behavior you are changing. Follow other links only when you cross that boundary. For a long file, scan its headings first.

| Changing… | Read first |
|---|---|
| Runtime ownership, Worker isolation or generated state | [Entry points](docs/architecture.md#entry-points-and-the-worker-boundary) or [build identity](docs/architecture.md#generated-and-registered-state) |
| Usage accounting, archive or worker | [Scans and anchors](docs/architecture/collection.md#scans-and-anchors), [retention](docs/architecture/collection.md#session-retention) or [worker](docs/architecture/collection.md#usage-worker) |
| Watch roots, events or targeted refreshes | [Watching](docs/architecture.md#watching), [partition invariants](docs/providers/README.md#partition-invariants), and the matching provider note's source rules |
| Session grouping or live activity | [Relationships](docs/architecture.md#session-relationships) or [activity](docs/architecture/desktop.md#live-activity) |
| Limits runtime or provider requests | [Refresh](docs/architecture/limits.md#refresh-and-retention) or [transport](docs/architecture/limits.md#outbound-transport) |
| Settings, credentials or account identity | [Storage and redaction](docs/architecture.md#settings-and-credentials), [slots](docs/architecture/limits.md#account-storage) or [account owners](docs/desktop-account-owners.md) |
| Existing provider under `src/{shared,electron}/providers/<id>/` | Match the id with `grep -lE '^ids:.*[[, ]<id>[],]' docs/providers/*.md` and use `read_when`. If absent, check [layout](docs/providers/README.md#where-provider-code-lives), code and tests |
| Add or rename a tracked client | [Client checklist](docs/providers/README.md#adding-a-tracked-client) and [partition invariants](docs/providers/README.md#partition-invariants) |
| Add or rename a limits provider | [Limits checklist](docs/providers/README.md#adding-a-limits-provider) |
| Desktop windows, publication or plugins | [Desktop](docs/architecture/desktop.md) or [publication](docs/architecture/desktop.md#publication) |
| Hub persistence, sync or subscriptions | [Storage](docs/architecture/hub-sync.md#storage-and-shutdown), [sync](docs/architecture/hub-sync.md#shared-sync-content) or [subscriptions](docs/architecture/hub-sync.md#shared-subscriptions) |
| Device wire fields or HTTP endpoints | Matching endpoint in [API](docs/API.md). For ingest start with the [field index](docs/API.md#post-apiingest) |

Before changing runtime behavior, identify the relevant entry point, authoritative implementation, and affected callers. Scale investigation to the task; resolve any mismatch with documented contracts before editing.

Reading guidance does not require editing it. Update the narrowest relevant section in the same change when that change invalidates guidance or introduces a constraint a future change could silently break. Correct or remove stale text in place rather than appending history. Restoring documented behavior or refactoring usually needs no documentation edit.

## Tripwires

- **Worker isolation.** `worker/` cannot import above itself. Edit `src/shared/`, never the `@generated` copies under `worker/src/shared/`, then run `npm run sync:worker`; CI fails on drift. Modules in that closure stay free of Node built-ins. → `docs/architecture.md` (Entry points)
- **Hub build marker.** Run `npm run update:hub-build` once after the final Hub/shared change; never hand-edit generated Worker metadata. `limits/providers.js` is in the Hub core, so adding, reordering or renaming a limits provider moves the marker too. → `docs/architecture.md` (Generated and registered state)
- **tokscale binary.** Only app, agent and packaging entry points run `ensure:tokscale`; install, hub, lint, test and verify must never download it. → `docs/architecture.md` (Generated and registered state)
- **One full scan, exact deltas.** Full ticks read today/month/allTime from one `--window` scan, or serially on binaries without it; watch ticks scan `--today` only and apply an exact delta. Do not parallelise the scans or turn the delta into an estimate. → [Accounting](docs/architecture/collection.md#scans-and-anchors)
- **No watch cooldown.** The product promises 3–5 s updates; a mid-tick watch event re-arms the debounce. Do not add a cooldown, and do not watch the self-synced tokscale cache dirs (they re-trigger forever). → `docs/architecture.md` (Watching)
- **Client ids are partition keys.** Each tracked-client id must be a fixed point of `normalizeClientName()`, every tokscale alias must filter back to its parent, and the filter must never emit `synthetic`. → `docs/providers/README.md` (Partition invariants)
- **Limits refresh triggers.** Local token usage never triggers a limits refresh, and `burn-rate` stays out of `COOLDOWN_BYPASS_REASONS`. → [Refresh](docs/architecture/limits.md#refresh-and-retention)
- **Electron transport.** Provider calls take the injected transport. Under Chromium never set a `Host` header, keep `credentials: 'omit'`, and expect a cross-origin `Referer` with a path to be cancelled. → [Transport](docs/architecture/limits.md#outbound-transport)
- **Credentials stay in main.** Renderer settings are default-deny; a raw credential crosses only through an explicit allowlist. New fixed credentials declare a `storePath` in the provider's `account.js` (`CREDENTIAL_SETTING_PATHS` derives from it) — never a literal entry in `credentialStore.js`, never a provider-specific store. Limits account leaves must stay require-free; renderer form DTOs expose display/action metadata, never store paths, resolvers or secrets. → `docs/architecture.md` (Settings and credentials)
- **Public stats stay public.** In the Worker, the subscription version stamp and sync-settings revisions are added by `statsWithSubscriptionVersion()` on authenticated paths only; folding them into `getStats()` leaks through the unauthenticated public route. The Node hub has no public route, so its `getStats()` sets both directly. → [Subscriptions](docs/architecture/hub-sync.md#shared-subscriptions)
- **Balance quotas.** Key money display off `windows[].metric === 'credits'` through `limits/balanceDisplay.js`, never a provider whitelist; display-only percentages stay out of the wire shape. → [Balance quotas](docs/architecture/limits.md#balance-quotas)
- **Compatibility surfaces.** Settings keys, env vars, CLI flags, Hub endpoints and the wire shape have external users. Treat changes as breaking and plan the migration.

## Conventions

- **Consider ecosystem conventions first.** Justify a custom solution after weighing the standard library, framework or established pattern.
- **Work from evidence.** Fix demonstrated bugs and expected failures within scope without routine confirmation. Avoid speculative safeguards. Rarity alone cannot dismiss a correctness or security issue. Report material unresolved risks with evidence.
- **Validate at boundaries.** Normalize external and persisted data where it enters. Trust internal guarantees instead of repeating checks or masking invalid internal values with empty defaults, unless a new boundary or stronger invariant requires validation. Preserve compatibility checks.
- **Keep abstractions useful.** Extract helpers for meaningful duplication, clarity or ownership, including single-use helpers when appropriate. Avoid speculative reuse.
- **Don't add dependencies or new tooling without discussing it first** (in the issue or PR description).
- **Document a rule once.** Keep cross-runtime ownership and the reasons for shared constraints in [architecture](docs/architecture.md). Link to subsystem or provider guidance for exceptions. Keep local mechanics beside the code, regression scenarios in tests and change history in the PR. For public docs describe supported behavior, limits and examples. Verify claims against the implementation and prefer a lookup over a list that will drift.

### Commit messages

Use `<type>(<scope>): <subject>` with a conventional type (`feat`, `fix`, `refactor`, `docs`, `chore`, `perf`, `test`, …). Prefer the provider id for single-provider changes, otherwise the subsystem. Omit scope for cross-cutting changes. Aim for ≤72 characters. Add a body only for non-obvious rationale, tradeoffs or relevant issue context. Keep paragraphs unwrapped.

**Do:**

```
fix(dashboard): balance stat card widths
feat(wsl): scan usage from running WSL distros
docs(i18n): add Japanese README
```

**Don't** — vague subjects, or internal review/agent jargon (`P0`/`P1`, "review findings", "hardening pass"):

```
fix: address P0 review findings   ❌
fix: hardening pass round 2       ❌
fix: various improvements         ❌
```

Never add an AI `Co-Authored-By` trailer. **Do** keep the genuine human `Co-authored-by:` trailer on a multi-author squash (e.g. a maintainer follow-up on a contributor PR) and keep the `(#NN)` PR-number suffix GitHub appends to squash subjects.

### Pull requests

- PR titles follow the commit-message convention above — they become the squash-merge subject.
- In the description: summarize the change and why it is needed, link any related issue, and record checks and results, including `npm run verify` or why it could not be completed. For bug fixes, include a regression check that fails before and passes after the fix, or explain why that proof is unavailable.
- Match further validation to the changed behaviour: include reproducible before/after evidence where applicable (screenshots/GIFs for UI changes), and state relevant untested platforms and outstanding manual acceptance checks. Documentation-only edits need relevant guidance/link checks; unrelated manual runtime checks are not required.

### Authoring GitHub content via `gh`

Pass PR/issue bodies and comments via file (`gh issue comment --body-file <path>`, `gh api -X PATCH … -F body=@<path>`). Inline shell interpolation can corrupt Markdown backticks. Keep paragraphs continuous and let GitHub wrap them.

---

# TokenLedger 定制章节（yunmin311 fork）

> 上游内容以上全部保持原样；以下仅约束本 fork 的定制开发。

## 项目定位

TokenLedger = 在 token-monitor 基础上定制的**全桌面统一计费中枢**：Windows + WSL 双环境、token/积分双轨、credits↔token 回归校准。完整规划见 `docs/tokenledger/统一Token计费中枢-立项报告书.md` 与 `统一Token计费中枢-设计书.md`（视觉令牌表、移植性规约、里程碑 M0–M4 均在其中，动 UI 前必读设计书 §3 与视觉令牌表）。

## 硬性边界

- **只在本仓库（E:\1project\tokenledger）内工作**；严禁读取、修改 E:\1project 下任何其他项目目录。
- 与上游的差异一律收敛在明确标注的定制模块；不重写上游核心，保持可 rebase。

## 定制规约（摘要，全文见设计书）

1. UI 重做遵循 cc-switch 视觉令牌表（设计书 §3 顶部）；左侧工具导航制。
2. 可移植性六条硬规约（设计书 §13.3）：adapters/core 禁止宿主 API import；壳层只经 IShell 接口；DB 访问走 repository 层；子进程协议 JSON-line；profile 纯 JSON；core/adapters 测试必须在纯 Node 跑通。
3. 积分/置信度模型：`exact / vendor / estimated` 三级，全链路可见；WorkBuddy `credit_json` 双轨回归需样本 ≥50 且 R²≥0.9 才生效。
4. 提交信息英文 conventional commits；对话与文档中文。

## 里程碑验收

### M0（已完成 2026-10-25）

- [x] fork 落地 E:\1project\tokenledger，origin=yunmin311/tokenledger，upstream=Javis603/token-monitor
- [x] npm ci + vendored tokscale 4.20.0 就位
- [x] `npm run agent:once -- --dry-run` 出数：**六源**（ZCode/Claude/Codex/OpenCode/WorkBuddy/DSH），WSL codex+claude 自动并入；今日 114.8M tok / $12.93
- [x] 首次及后续 verified push（f7da899e → 36aa1954 → ef266e59）
- [x] `npm run dist:win:dir` 构建链通过（dist/win-unpacked 408MB，含 tokscale 内核）
- [~] `npm run verify`：ESLint 绿；测试套件含真实数据扫描、整体极慢，按文件拆分验证（M1 待办）

### M1（进行中）

- [x] `providers/workbuddy/credits.js`：credit_json → 负积分流水采集器（5 单测 + 真库冒烟 192 事件/45 会话/6348 积分）
- [x] credits 全链路：agent 附加 → `shared/credits/summary.js` 线格式 → usage.js 白名单 + limitsOnly 保留 → hub 存储（9 单测）
- [x] worker 闭包收录 credits/summary.js（hub-build-manifest + sync:worker + hub build marker）
- [~] verify 定论（2026-10-25，本机）：ESLint 绿；按目录串行扫荡 docs/hub/scripts/worker 全绿，electron 3497 过 / 3 挂，agent 42 过 / 1 挂，shared 15 分钟仍跑不完（尾部为 WSL 真实数据扫描测试）。全部 40+ 失败已用 upstream/main 纯净 worktree 基线对照证明为**本机既有环境性失败**（基线同样 39 挂、同样超时），与本 fork 改动无关。全套件并发直跑会在 shared 段停摆，**本机验收以按目录串行为准**。
- [x] Trae·CN / Cursor / Copilot 额度：**上游已有 provider**（`src/shared/limits/providers.js` 已注册，providers/trae|cursor|copilot 目录齐全），仅需用户配置凭据，无开发量
- [x] 水位增量：**上游既有设计复核通过**（`applyPeriodDelta` 锚点精确增量 + WSL `wslAnchor` 冻结，见 docs/architecture.md "Exact accounting"）

### 策略修订（2026-10-25，用户拍板）

**UI 一律不重做**：上游 token-monitor 界面（含 Windows 玻璃 Edge Dock `TokenMonitor.DockBackdrop.exe`、托盘、悬浮窗、面板）为唯一视觉与交互基线，只做加法。原 M3"UI 重做（cc-switch 风）"取消。剩余建设项：renderer 积分呈现 → M2 回归校准模块 → 置信度标注呈现。
