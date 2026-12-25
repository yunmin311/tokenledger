# TokenLedger · 上游同步与配置指南

## 一、日常自动更新（已配置）

**原则：绝不使用应用内“检查更新”安装官方版**——更新器指向 Javis603 的 release，装上会覆盖本 fork 的积分/校准功能（`automaticAppUpdates` 保持关闭）。上游源码通过下面的脚本自动同步。

- **脚本**：`scripts/tokenledger-sync-upstream.js`（纯 Node，无额外依赖）。
- **定时**：Windows 计划任务 `TokenLedger Upstream Sync`，每天 **04:00** 检查一次；机器休眠/关机错过时，开机后补跑（StartWhenAvailable）；只在当前用户登录时运行，便于更新后重启窗口。
- **触发后做什么**：
  1. 要求当前在 `main` 且工作区干净，否则拒绝并写状态。
  2. `git fetch upstream`（自动剥离 WorkBuddy 的代理变量，失败重试 3 次）。
  3. 无新提交 → 写 `state: up-to-date` 退出，不动本地也不碰远端。
  4. 有新提交 → 先停掉正在运行的 TokenLedger，建本地备份分支 `backup/pre-sync-<时间>`，再 `git merge upstream/main`。
     - 只有生成物冲突（`src/shared/hubBuildRegistry.json`、`worker/src/shared/**`）会自动取上游版本并在随后重新生成；
     - 其他任何冲突 → `git merge --abort`，写 `state: conflicts` 并附文件清单，重启旧窗口，等你或 AI 手工解决。
  5. 重新生成 `update-hub-build.js` + `sync-worker-shared.js` 产物，有改动就自动提交。
  6. 依赖有变化（`package.json` / `package-lock.json`）→ 旧 `node_modules` 先改名备份，再 `npm ci`（带 Electron npmmirror 镜像），补 Electron 二进制与 pinned tokscale（`ensure-vendored-tokscale.js` 失败时用 `gh release download` 兜底）。
  7. 门禁：`eslint .`、`npm run typecheck`、`tests/shared`、`tests/electron`、`tests/hub`（按目录跑避免全量并发停摆；某个目录首次失败会重跑一次排除偶发抖动）。
  8. 全绿 → **只在本地提交**（`state: updated-local`），**不自动 push 任何远端**；更新前窗口在运行的话，通过桌面快捷方式自动重启。需要备份到 origin 时，人工确认本地稳定后再手动 `git push origin main`。
  9. 任一步失败 → `git reset --hard <pre-sha>` 回滚、恢复旧 `node_modules`、重启旧窗口，写 `state: failed` 及输出尾部。
- **状态与日志**：`%APPDATA%\TokenLedger\upstream-sync\status.json` 与 `sync.log`（超过 1 MB 自动裁剪）。
- **手动操作**：
  - 只看有没有更新：`node scripts/tokenledger-sync-upstream.js --check`
  - 立刻跑一次完整同步：`node scripts/tokenledger-sync-upstream.js`
  - 查看计划任务：`Get-ScheduledTask -TaskName 'TokenLedger Upstream Sync' | Get-ScheduledTaskInfo`
  - 立即触发计划任务：`Start-ScheduledTask -TaskName 'TokenLedger Upstream Sync'`

## 二、当前基线与同步记录

- 当前基线：**v0.114.0**（上游 2026-12-25 的 `3e07477e`，另含随后 2 个提交 `ab5e5b0e`、`9b2897f5`）。
- 2026-12-25 从 v0.87.0 追平（跨越 659 个上游提交），合并提交 `ea1e6fca`；同时把 fork 自有提交保留在 first-parent 上。
- 本轮冲突处理要点（约 35 个文件）：
  - 积分/校准（WorkBuddy、Trae CN）UI 挂钩迁移到上游新版 Home、Edge Dock、Repository 结构；Edge Dock 双击打开客户端功能保留。
  - Antigravity 思考等级折叠并入上游新增的 route-id 别名表（`ANTIGRAVITY_MODEL_ALIASES`）；旧手动 alias 兼容继续生效。
  - WSL 后台扫描通道、killable 子进程（`wslScanWorker.js`）、独立 `TOKSCALE_CONFIG_DIR`（`tokscale-wsl`）、超时窗口保留上批完整快照继续保留；WSL 窗口超时下限统一 300s（`minWindowTimeoutMs`），避免 9P 大历史在 120s 被截断。
  - collector 锚点 `configKey`（token 身份）与 `pricingChanged` 保留，同时接受上游的 `pricingCatalog` 刷新与 `allowRepricing` 逻辑。
  - 上游 v0.114 把 `docs/architecture.md` 拆成 `docs/architecture/*.md`；fork 约定留在 `docs/tokenledger/` 与 `AGENTS.md` 的 TokenLedger 章节。
  - 生成物 `hubBuildRegistry.json`、`worker/src/shared/**` 用脚本重新生成，不手改。
- 本轮门禁：ESLint / typecheck 通过；`tests/shared` 5726 通过、`tests/electron` 7303 通过、`tests/hub` 164 通过（另有少量环境跳过）。

## 三、手动同步流程（排障或需要自己动手时）

```bash
cd E:\1project\tokenledger
git fetch upstream                       # 拉官方
git checkout main
git merge upstream/main                  # 日常用 merge；提 PR 用干净分支 cherry-pick
npm ci                                   # 依赖变化时
node scripts/ensure-vendored-tokscale.js # 校验/补 pinned tokscale
npm run update:hub-build                 # 改过 src/shared 必须（worker 闭包 + hub 构建标记）
npx eslint .                             # 门禁
npm run typecheck                        # 门禁
node --test "tests/shared/**/*.test.js"  # 按目录验收（全量并发在本机会停摆）
node --test "tests/electron/**/*.test.js"
node --test "tests/hub/**/*.test.js"
# 先本地验证稳定，确认后再手动推送备份；upstream 已禁用 push
git push origin main
```

**三个必须记住的坑**（脚本已自动处理，但手工操作时仍会遇到）：

1. **别名环境变量会杀死 Electron**：WorkBuddy 会导出 `ELECTRON_RUN_AS_NODE=1` 和 `NODE_OPTIONS`，直接 `npm start` 会当纯 Node 跑、窗口不出现。启动一律用 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm start`（或直接用桌面快捷方式）。
2. **`npm ci` 之后两个二进制都得手工补**（GitHub 直连下载会超时）：
   - Electron：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js`
   - tokscale：`gh release download <releaseTag> --repo Javis603/tokscale --pattern tokscale-win32-x64.exe --clobber --dir <tmp>`，覆盖到 `node_modules/@tokscale/cli-win32-x64-msvc/bin/tokscale.exe`，再跑 `node scripts/ensure-vendored-tokscale.js` 校验 sha256。
3. **git 不要走 WorkBuddy 出口代理**（`https_proxy=127.0.0.1:51930` 会 502）：手工命令前先清掉 `https_proxy` / `HTTPS_PROXY` / `http_proxy` / `HTTP_PROXY`；GitHub TLS 握手偶尔抽风，重试通常即可。

**手工解决冲突后的提醒**：

- 先 `git status` 确认没有残余冲突标记；
- 跑完 `update-hub-build` + `lint` + `typecheck` + 三个测试目录再提交；远端推送必须等本地确认无误后再单独做；
- 重启 TokenLedger 让新版本生效；`settings.json` 的修改必须先停 widget，否则会被运行中的进程回写覆盖。

## 四、本机推荐配置

| 设置 | 建议 | 原因 |
|---|---|---|
| 系统玻璃 systemGlass | **关**（已写好） | Windows acrylic 本机渲染不完整 → 四角白色直角；关闭走真透明圆角 |
| 应用内自动更新 | **保持关**（已是） | 防官方包覆盖 fork |
| Trae CN 额度 | 约两周需更新一次 cookie | `X-Cloudide-Session` 是会话 cookie；设置 → Trae CN 账号 → 浏览器 Cookie 粘贴并保存 |
| WSL 扫描 | **开**（`wslScanEnabled: true`） | 本机 agent 主要在 WSL 里运行；开启后由后台通道扫描，不阻塞主面板 |
| 托盘内容 | 可切 tokens/cost/bars | 默认显示当期用量最高 agent 的 logo |
| DeepSeek 额度 | 已通过 `.env` 配好 | 余额卡片已就绪 |
| ZCode / Codex / Claude 历史基数 | `manualUsageBases`（3 条已配） | codex +453,699,906 按模型 `gpt-5.6-sol`；zcode +123,033,649 按模型 `glm-5.3-flash`；claude 按模型 4 条合计 18,890,164,300（含 output/cacheRead/cacheWrite 分量，来自公司机 /stats，分量已折进对应六处映射）。均为恒定 allTime 偏移，改数字后重启生效；**基数只进 allTime，不进逐日热力图**（热力图=本地逐日档案，自 2026-04-20 起，内部一致已审计：77 天 perClient 合计与日总量 0 误差） |

## 五、隐私与数据安全边界

- credits 线上内容 = 模型名 + 积分数值 + 请求哈希 + 会话 id（无路径/内容/凭据），hub 归一化全部截断封顶。
- `.env`（DEEPSEEK_API_KEY）已 gitignore，永不入库。
- 项目路径仅存于本机设备记录，不进 credits 块；提 PR 前的 diff 已做隐私扫描（0 命中）。
- `settings.json` / `credentials.json` 在 `%APPDATA%\Token Monitor\`，不进仓库；同步脚本只读 git 仓库，不碰这些文件。

## 六、待观察 / 待办

- Trae CN cookie 过期需用户重新提供一次（会话 cookie，约 2 周）。
- Antigravity 额度探针仍只发现 Windows 本地语言服务器；本机 Antigravity LS 跑在 WSL 里，因此额度流为空（token 用量正常记录）。需要时可给 probe 增加 WSL 发现文件支持。
- Codex SQLite / WorkBuddy 云端接入尚未做（目前无新数据，暂列观察）。
