# Pi 本地扩展与运行环境维护日志

> 维护目录：`F:\ai-project\my-pi-extentions`（所有自研扩展源码统一放在 `extensions/`，所有文档统一放在 `docs/`）  
> 运行基线：Windows、Node.js v24、`@earendil-works/pi-coding-agent@1.11.0`（2026-12-29 核对本机实际安装版本；此前条目中的 `1.12.0` 与实际不符，以本行为准），主工作仓库 `dcom`。  
> 本文件为总维护日志（按时间倒序记录已完成变更、当前有效基线及后续待优化问题）；单扩展架构设计归档于同目录：[shell-guard-design.md](shell-guard-design.md)、[mini-subagent-design.md](mini-subagent-design.md)、[context-trim-design.md](context-trim-design.md)、[file-outline-design.md](file-outline-design.md)、[pi-bot-design.md](pi-bot-design.md)；三扩展共用的治理规则见 [governance-design.md](governance-design.md)。

---

## 一、当前有效基线（截至 2027-01-02）

| 维度 | 当前生效配置 / 状态 | 最近验证结果 |
|---|---|---|
| 自研扩展 | `extensions/shell-guard`（Phase 1 + Phase 2 增强）+ `extensions/mini-subagent`（4 工具 + `/agents` + Widget/`/agents view` + worktree）+ `extensions/context-trim`（微压缩 + `/context`/`/context-view` + O(1) 页脚）+ `extensions/file-outline`（只读单工具 `file_outline`，单文件行号大纲 <= 3 KB）+ `extensions/pi-bot`（Phase 1–4：4 工具 + `/bot` + `dashboard.ts` 单团队/`--all` 全局看板 + 验收/巡检/重派/预设） | `npm test` **299/299 通过**（20 个文件），包含临时 Git 仓库、Windows 后台任务及扩展离线加载测试 |
| 启用插件 | `pi-web-access`、`pi-btw`、`cc-safety-net`、`@ff-labs/pi-fff`；5 个自研扩展（含 `file-outline`）均已挂载进本机 `settings.json` | 12 个扩展离线冷加载 0 报错；`pi-context-view`、`pi-deltabox`、`@plannotator/pi-extension` 已停用，`pi-subagents`/`orca-*` 已清理 |
| 自动压缩（`settings.json`） | `compaction.modelOverrides` 覆盖 6 个 Magpie 1M 模型，2026-12-29 调优为 `reserveTokens=720000`（触发线 280k）、`keepRecentTokens=12000`（缓解中文 `chars/4` 低估导致的 3–5 分钟高频压缩） | `SettingsManager` 解析 0 报错；`dcom2` 实测此前 180k 线触发 30 次压缩；按压缩后约 65k–90k tokens 的实测占用，180k→280k 触发线使单轮压缩间的净余量约从 90k–115k 增至 190k–215k |
| 搜索配置（`pi-fff.json`） | `mode: "tools-and-ui"`、`enableHomeDirScanning: false`、`enableFsRootScanning: false`；`settings.json` 保留 `defaultTools: ["+grep", "+find"]` | 原生 `grep`/`find` 与 FFF `ffgrep`/`fffind` 均通过；`$HOME` 禁扫时原生工具回退正常；`multi_grep` 按上游默认关闭 |
| MCP 配置（`mcp.json`） | `playwright`、`chrome-devtools`、`postgres` 均为 `enabled: false`；`stitch` 已由用户手动关闭；`dcom` 无项目级 `.pi/mcp.json` | 临时 Pi RPC 进程（`--offline --no-session`）确认零常驻 MCP 子进程 |
| `dcom` Git 加速 | 本地配置开启 `core.fsmonitor=true`、`core.untrackedCache=true` | `fsmonitor-daemon` 监听中；`git status --short` 降至 **246 ms**（原 5.8–6.7 s）；临时探针已清理 |
| 明确未动边界 | 未改 Pi `httpProxy`、Windows 用户环境变量 `NO_PROXY`；未强行重启现有旧会话；未启动 Stage 2 新扩展 | 符合边界约定 |

### 当前自然观察项（随日常使用验证，不额外空跑）

1. 12 月 25 日残留的两个旧 Pi 会话在空闲退出重开后，确认 `~/.pi-lens/latency.log` 不再新增写入（旧进程 WMI 轮询消失）。
2. 新会话在 280k 压缩线 + `context-trim` 已挂载下的自动压缩频率、压缩耗时、摘要质量与压缩后上下文规模。
3. 交互式 TUI 的 `@` 补全体验，以及 `context-trim` 在真实长会话中的前缀缓存命中率、按批冻结节奏与状态栏表现（`pi-context-view` 已于 2026-12-29 停用）。
4. `mini-subagent` 在真实多子 Agent 并发及 `edit + worktree` 隔离时的实际工具加载、`shell-guard` 生效与 worktree 回收情况（已替代原 `pi-subagents` 观察项）。

---

## 二、更新记录日志

### 2027-01-02 · 五个扩展的审计修复

- pi-bot 统一校验任务版本、消息与目标实例，拒绝过期派发和迟到回写。明确拒绝的待派任务可重试。看板确认绑定团队代次与终端实例，巡检修正离线属主建议。团队列表用 existing_worktrees 表示现存工作树数量。
- mini-subagent 等待运行中的子会话真正退出，FFF 回退前释放旧会话，普通关闭可以再次尝试清理。两种代理在工作树回收前校验目录身份，拒绝跳转路径。
- shell-guard 以句柄及创建时间核验 Windows 进程，修正后台等待、截断错误锚点及多行重试脱敏。环境测试只打印目标 PATH 条目，避免较长 PATH 导致断言内容被截断。
- context-trim 修正压缩后统计、触发线和暂停状态。file-outline 跳过 YAML 标量正文并修正 Java、TypeScript、OpenAPI JSON 的提取。

### 2026-12-30 · Codex (`t1c`) 对 `d1a94db` 复核两项闭环（解锁派发恢复与看板单调刷新）

1. **P1 统一版本保护 `markTaskDispatchBlocked`（`extensions/pi-bot/{manager,index,dashboard}.ts`）**：`dispatchTaskAssignment` 在派发前预检或 `deliverToTarget` 返回 `"target_finished"` 时，统一按 `dispatch_version` 原子回退任务为可重试 `blocked` 并跳过 `updateBotCurrentTask`/`updateTaskLabel`（覆盖 `collectUnlockedTasks` 解锁派发与实例更换场景，不再卡在 `pending` 也不给失败目标挂 `current_task_id`）；`/bot retry` 与看板确认区分 `superseded` 与失败回退措辞。
2. **P2 看板单调刷新序号（`extensions/pi-bot/dashboard.ts`）**：拆分为 `teamGeneration`（仅切队/停用递增）与 `refreshSeq`/`lastCommittedRefreshSeq`（`reqSeq > lastCommittedRefreshSeq` 即允许提交并推进），既保持跨团队切换隔离与防乱序回退，又避免同团队串行 `hc.get` 重叠刷新时全部被新请求取消导致饥饿。
3. **验证**：新增 2 项回归测试，`npm test` **286/286 通过**（20 个文件），本机 12 扩展冷加载 0 报错。

### 2026-12-30 · Codex (`t1c`) 对 `319ca1e` 复核遗留 4 项问题收口

1. **ANSI/BEL 前置剥离（`extensions/_shared/core/diagnostics.ts`）**：`redactCore()` 先调用 `stripAnsiAndBell()`（保留 `\n`/`\r`/`\t`）再执行 `redactCommandBlocks` 与 `redactSensitiveKeyValues`，消除 `token\x1b[0m=abc123` 等彩色日志转义绕过。
2. **`retryTask` 无属主拒绝与派发失败回退（`extensions/pi-bot/{manager,index,dashboard}.ts`）**：`retryTask` 在有未完成依赖时同样要求有效 `assignee`（防止落入无属主 `pending` 死锁）；`dispatchTaskAssignment` 返回 `"target_finished"` 时在锁内将任务恢复为可重试 `blocked` 并附原因备注，`/bot retry` 与看板均如实回报 `ok: false` 失败状态。
3. **看板并发 `refresh()` 防串团队（`extensions/pi-bot/dashboard.ts`）**：新增 `refreshGeneration` 并在 `hc.get` 循环前后校验 `reqGen === this.refreshGeneration && this.team === reqTeam`，切队或停用后丢弃过期刷新；`isCurrentTeamWritable()` 同步核对 `this.data.team === this.team`。
4. **预设 `cwd` 校验（`extensions/pi-bot/manager.ts`）**：`applyPreset` 比对现有活跃 Bot 时纳入 `comparablePath(existingBot.cwd) === comparablePath(effectiveCwd)`，不同工作目录报 `status_mismatch`。
5. **验证**：新增 4 项针对性回归测试，`npm test` **284/284 通过**（20 个文件），本机 12 扩展冷加载 0 报错。

### 2026-12-30 · `context-trim` `/context-view` 与 O(1) 页脚 + `pi-bot` Phase 4 验收/自检/重派/预设编排（含 Codex `t1c` 五项联合评审修复）

1. **`context-trim` O(1) 用量页脚与 `/context-view` 别名（`extensions/context-trim/{viewer,index}.ts`）**：
   - 修复 `t1c` 指出的 P0 性能隐患：废弃 `agent_end` 中调用 `ctx.getContextUsage()` 与逆扫 `event.messages`；改为 `message_end` 仅缓存最新一条有效 assistant `usage`（`agent_start`/`session_start`/`session_shutdown`/`session_tree`/`session_compact` 清空），`agent_end` 仅读取该单条缓存与 `ctx.model.contextWindow` 更新 `USAGE_STATUS_KEY = "context-view"`（`ctx <used>/<trigger> · CH <pct>%`），并用 `Proxy` 零扫与 `getContextUsageCalls === 0` 单测锁定。
   - 新增 `/context-view` 命令作为 `/context` 按需查看器别名。
2. **共享整块多行脱敏（`extensions/_shared/core/diagnostics.ts`）**：
   - 新增 `redactMultiline(text, maxLines, maxLineChars)`：先整块执行 `redactCore`（防止 `command: cat <<EOF\n...\nEOF` 多行 heredoc 跨行泄露），再截取尾部、剥离控制符/BEL `\x07` 与按行裁剪；`pi-bot` `readBotLogs`、Diff 与看板 `l` 日志弹窗统一复用。
3. **`pi-bot` Phase 4 核心能力与竞态加固（`extensions/pi-bot/{store,manager,dashboard,index}.ts`）**：
   - **只读验收与巡检**：新增 `inspectBotDiff`（`/bot diff <name> [--team <t>]`）、`summarizeTeam`（`/bot summary [team]`）与 `diagnoseTeam`（`/bot doctor [team]`），严格只读不触发 `reconcileTeamState` 或目录清理，`hc` 不可用时降级标 `hc_status: "unknown"`。
   - **任务重派与既有缺陷修复**：新增 `retryTask`（`/bot retry <task_id> [--assignee <name>] [--team <t>]`），在 `DAG -> task` 锁内校验 `team_epoch`/`dispatch_version` 与可重试状态，依赖满足时强制目标属主 `live`（否则原样拒绝），仅重置相关 `pair_guard_reset_at`；同步修复 `restartBot` 使用合法 `MessageType: "task"` 且 `send` 失败时不误报 `resumed_task_id`、`dispatchTaskAssignment` 校验 version/instance、`blockTasksAndAlert` 锁内重验归属/状态。
   - **团队预设编排**：`store.ts` 新增 `presetsDir`/`loadCustomPreset`/`listCustomPresets`（限定 `presets/` 子目录 `realpath`、<= 64 KB 普通文件、未传 `profile` 时强制显式 `mode`）；`manager.ts` 内置 `dev-pair` 与 `review-squad`，`applyPreset`（`/bot preset`）禁止自定义覆盖内置、拒绝自动复活 `closed` 团队，并在启动前预检权限、容量与同路径 `edit` 冲突，实现幂等启动。
   - **看板增强（保持纯 Node）**：`dashboard.ts` 新增 `d`（Diff 弹窗）、`D`（Doctor 弹窗）、`x`（绑定 `team+epoch+version` 确认重试，只读/切团队拒绝或取消）、顶栏 `⚠ N alerts` 徽标与按团队记录的升高单次 `\x07` 响铃（首次加载、切团队及刷新失败不误响）；`governance.test.ts` 纯 Node 导入图与 `pi-bot/index.test.ts` 4 工具 / <= 4.5 KB 门控持续通过。
4. **验证**：`npm test` **282/282 通过**（20 个文件）；本机 `~/.pi/agent/settings.json` 离线 `DefaultResourceLoader` 冷加载全部 **12 个扩展 0 报错**（含 `context-view` 与 `bot`）。

### 2026-12-30 · 新增 `file-outline`（P1）：单文件只读结构大纲定位（<= 3 KB UTF-8）

1. **新建 `extensions/file-outline/`**（零 npm 依赖、零常驻进程、单工具 `file_outline`、Schema < 700 B、与 `shell-guard` 及其他扩展零耦合）：`outline.ts`（纯 Node，仅依赖 `_shared/core/utf8.ts`）与 `index.ts`（SDK 仅类型引用）。
2. **语言与业务文件覆盖**：Java/Kotlin（含 Spring `@RestController`/`@RequestMapping`/`@GetMapping` 等路由、嵌套类、构造与方法及 Unicode 标识符）、TypeScript/JavaScript、Python、Go、Rust、SQL、OpenAPI（YAML/JSON 路由/方法/summary/schemas）、通用 YAML/JSON（仅键名不输出配置值防泄密）、Markdown（跳过代码围栏并计算章节起止行）、XML（MyBatis `*Mapper.xml` 与 Maven `pom.xml`）。
3. **硬边界与安全保护**：单次输出严格 <= 3072 B UTF-8（支持 `offset`/`limit`/`max_depth`/`kind` 分页与过滤）；拒绝缺失文件、目录、含 NUL 字节的二进制文件与超 2 MiB 超大文件。
4. **验证与挂载**：新增 `file-outline.test.ts`（5 项），`governance.test.ts` 扩展互不 import 名单纳入 `file-outline`，`npm test` **276/276 通过**（20 个文件）；已挂载进本机 `~/.pi/agent/settings.json`，离线 `DefaultResourceLoader` 冷加载全部 **12 个扩展 0 报错**；新建 [file-outline-design.md](file-outline-design.md) 并同步 [README.md](../README.md)。

### 2026-12-30 · 五项增强落地：`/context` 上下文分布查看器、`shell-guard` 大输出 Head+Tail / PowerShell 后台与 Windows 孤儿树清扫、`pi-bot` Phase 3 多团队总控与恢复增强

1. **`context-trim` 新增按需 `/context` 查看器（`extensions/context-trim/viewer.ts` + `index.ts` + `_shared/core/display.ts`）**：替代已停用的 `pi-context-view`，零新增模型工具、零每轮开销。以 Pi 真实 `ctx.getContextUsage()` 与最新 assistant provider `usage` 为锚点（诚实区分实测/实测+增量/粗估），展示窗口占用、自动压缩线余量、经验 `B/tok` 密度、前缀缓存命中率、按有效字节校准的分类占比、按工具汇总与脱敏 Top-10 大输出；提供交互式 TUI 覆盖层（支持 Kitty 键序列、`t` 立即冻结、`r` 刷新、无 `ui.custom` 降级 `notify`）。`ContextTrimmer.inspectEntries` 严格只读不推冷却。
2. **`shell-guard` 大输出 Head+Tail 截断与超时引导（`extensions/shell-guard/head-tail.ts` + `guard-only.ts`）**：在 `tool_result` 仅对 Pi 原生已截断（`details.truncation.truncated === true` + `fullOutputPath`）的 `bash`/`powershell` 结果只读扫描前 512 KiB，拼入首部 4 KiB 预览 + 首个错误锚点（4 KiB / ~25 行，覆盖 Maven `COMPILATION ERROR`、`javac` `cannot find symbol`/`package ... does not exist`、`Tests in error:`、`[ERROR]`/`FAILED`/`Exception` 等）+ 原始尾部（短输出零改动），主会话与 `mini-subagent` `edit` 子会话自动同时受益；同步修正 `shell_guard_policy` 明确禁止给构建/测试命令手拼 `| head`/`| tail`（消除与 Speckit 规则冲突），并在 `find`/`grep` 超时时附加 `[shell-guard:search-timeout]` 快路径纠偏提示。
3. **`shell-guard` PowerShell 后台托管 & Windows 孤儿子孙进程清扫（`extensions/shell-guard/background.ts` + `shell-tasks.ts`）**：新增 `powershell` 工具后台包装（复用 `createPowerShellToolDefinition` / `getPowerShellConfig`、`ShellTasks`、`shell_task` 与 `/bg`，同样拦截裸交互式 `pwsh`/`powershell`）；Windows 上在 `taskkill /F /T /PID` 失败或管道排空窗触发时，利用 Windows `ParentProcessId` 不可变特性 + `CreationDate` 防 PID 复用做 `Win32_Process` BFS 清扫孤儿子孙进程树。
4. **`pi-bot` Phase 3 多团队总控 + 协作容错增强（`extensions/pi-bot/{store,manager,dashboard,index}.ts`）**：
   - `dashboard.ts` 新增 `--all` 全局总控模式（`bot:hub` Space，顶部 Teams 栏支持 `[`/`]` 与 `1–9` 跨团队切换）、`--readonly` / 已关闭团队只读保护（禁 `k`/`R`）、`l` 脱敏日志弹窗与 `R` 二次确认原位重启（保持零 Pi SDK/`typebox` 纯 Node 依赖边界）；
   - `manager.ts` & `/bot` 新增 `use <team>`、`status [team]`、`close-team [team]`、`open-dashboard [team|--all]`、`prune-team <team>`（严格校验已关闭且无残留/脏 worktree 才删目录）、`logs <name> [lines] [--team <t>]`（经 `redact()` 脱敏）、`restart <name> [--team <t>]`（安全收敛旧终端、保留配置原地拉起并自动续接未完成任务）；`/bot teams` 增补异常 Bot/未完成与阻塞任务/脏 worktree 统计；不增加模型工具 Schema 体积。
5. **联合审计深水边界收口（Codex `t1c` 三轮复核）**：
   - `extensions/_shared/core/diagnostics.ts`：`redactSensitiveKeyValues` 改用 `KEY_SEP_RE` + `VALUE_STICKY_RE` 线性扫描（32 KiB 重复 `a`/`key`/`A` 实测 < 1 ms），且大写日志前缀（`ERROR:`/`WARN:`）与内层赋值/CLI 参数互不吞噬；`Bearer` lookahead 遮蔽 `Bearer token.abc.def`；heredoc 改为 FIFO `heredocQueue`（支持 `cat <<A <<B` 多段、带点引号分隔符 `<<'END.DATA'`、严格区分 `<<EOF`/`<<-EOF` 与 `<<<` here-string、不可解析 opener 失败关闭），补 PowerShell 反引号续行。
   - `extensions/mini-subagent/{manager,index}.ts`：分离读取预留（`pendingStatusReads` 引用计数 + `deferredNotifies`）与确认消费（`consumedRunTokens` 仅在成功返回终态或 close 时写入），覆盖 `running` / `token=0` / 并发读写 / #1 开启 + #2 实时静音补发；`index.ts` `warn` 分支若 `status()` 已返终态直接交付。
   - `extensions/context-trim/{trimmer,viewer,index}.ts`：`/context-trim now` 与 `/context` 覆盖层 `t` 键共用 `formatFreezeNotice(count, enabled)`，在 `off` 暂停态如实提示需 `/context-trim on` 恢复后生效。
6. **验证**：`npm test` **271/271 通过**（19 个文件，+8 项新测试，含 `mini-subagent/index.test.ts` 端到端 `agent_end` 过滤重叠 #2 仅发 #1 一次验证）；本机 `~/.pi/agent/settings.json` 离线 `DefaultResourceLoader` 冷加载全部 **11 个扩展 0 报错**（命令新增 `/context`，工具新增后台托管 `powershell`）。

### 2026-12-29 · 联合审计修复：共享脱敏、mini-subagent 状态机边界、context-trim 批冷却与 reset 语义

来源：t10 + t1c(Codex) 对 `391f618..HEAD` + `context-trim` 的全量审计，P1/P2 一次性打包修复，配套回归测试与文档。

1. **共享脱敏（`_shared/core/diagnostics.ts`）**：`redact()` 先遮蔽独立 `Bearer|Basic <token>`（含 `token-*` 前缀，仅放行独立英文词 `token`/`tokens`），再遮蔽 `Authorization: Bearer <token>` 与未闭合引号密钥（如 `password='abc123`）；`command:`/`cmd:`/`argv:`/`env:` 改为单趟 O(n) 消费**整个命令块**（本行余下 + 缩进续行、`\\`/`|`/`&&`/`||` 续行、正确区分单/双引号状态的未闭合跨行、以及 `<<EOF`/`<<'EOF'` heredoc 块），之后的普通文本保留。`mini-subagent/viewer.ts` 的 `error:` 行渲染前经 `redact()`。
2. **pi-bot 身份门控**：`discoverIdentity()` 的 `instance_id` 改为 `(record.instance_id ?? null) === (labels.pi_bot_instance ?? null)` 双向严格等价——终端带 `pi_bot_instance` 而 team 记录缺 `instance_id` 时 fail-closed 为 `unverified`，不再误放行 edit。
3. **mini-subagent 交互与状态机**：`/agents view` 关闭确认改为绑定 `confirmCloseId`（目标被淘汰/消失立即自动取消，`y` 只关绑定的 id）；`pendingReceipts` 键改为 `${agent_id}:${run_token}`（同 Agent 两轮回执互不覆盖）；新增 `mutedExplicitly`（spawn/`agent_send` 显式 `notify_on_exit: false` 置 true，显式 true 或新一轮默认布防置 false），`pollSnapshot` 返回 `{ unchanged, wakeArmed }`——熔断按 `unchanged` 照常触发，但不再撤销显式静音，提示如实说明已静音且**不再建议 `end your turn`**（避免无唤醒挂死，引导先用 `agent_send notify_on_exit: true` 重新布防或待其他工作推进后再查）；`status()` 在等待返回时同步预标记、worktree 刷新 `await` 后若已切入新一轮则回滚预标记，保证消费状态严格绑定实际交付快照；`send()` 运行态改为**先校验后提交**（已进入 `max_turns` 暂停流程时拒绝实时提额/入队并提示原地续跑；范围/`> turns`/队列上限全部通过后才一次性改 `notifyOnExit`/`mutedExplicitly`/`maxTurns`/`queue`）。
4. **context-trim**：新增最小批间隔 `minTurnsBetweenBatches = 4`（首批无冷却；`pendingBytes >= emergencyBytes 128 KiB` 立即冻结；`now` 跳过冷却并清零；`onCompacted`/`onBranchSwitch`/`clearSession` 重置），修复连续 ≥ 32 KiB 输出每轮新冻 1 条破坏前缀缓存；`reset()` 改为把 frozen ∪ pending 移入**忽略集合**，`trim()` 跳过忽略条目，直到 `now`/压缩/`session_tree`/`clearSession`，修复 reset 后立即回冻；无 `toolCallId` 指纹补入 FNV-1a 内容哈希与序号（`role:toolName:timestamp:bytes:fnv1a#序号`）防同大小/同时间戳碰撞；`/context-trim off` 暂停期间归零 `lastStats` 并持续刷新 `candidates`（`now` 不用过期候选）；`now` 与 `off → on` 在下一次请求自动重亮状态栏；`savedBytes` 改为扣除完整占位文本字节（`composePlaceholder` 只截断一次）；新增 `session_tree` 监听（`/tree` 切分支清空 frozen/pending/ignored/冷却/统计，保留 `enabled` 与压缩计数，并清状态栏）；`/context-trim off` 提示明确“已裁剪条目立刻回到上下文、占用回涨”，设计文档准确区分 Pi 正常 `usage` 判断、估算回退与原生压缩读取原始会话日志，以及 `/fork`（`session_start`）与 `/tree`（`session_tree`）。
5. **P2**：`RetryCheck` 改为判别联合 `{ blocked: false } | { blocked: true; count; threshold; errorSignature }`（修复 `guard-only.ts` 中 `Extract<RetryCheck, { blocked: true }>` 退化为 `never`）；`normalizeCommandKey` 保留引号内空白（并识别 PowerShell 双引号内反引号 `` ` `` 转义）、只折叠引号外空白；本日志基线行“净可用空间翻倍”改为基于 dcom2 实测的客观范围（180k→280k 触发线使单轮压缩间净余量约从 90k–115k 增至 190k–215k）。
6. **测试**（+7，合计 **263/263**，19 个文件，默认与原生 `TEMP` 均全绿）：governance 16（Bearer/多行命令块脱敏、引号内空白、`RetryCheck` 联合类型静态断言）、context-trim 9（冷却合并 + 128 KiB 紧急通道、reset 保留原文不回冻、`session_tree` 清态、节省字节扣占位）、mini-subagent index 6 / manager 22 / viewer 6（双 `run_token` 回执、显式静音下熔断如实措辞、status 消费与 await 顺序、send 零脏写与暂停中拒提额、确认绑定 id 与淘汰自动取消、error 脱敏）、pi-bot manager 45（`instance_id` fail-closed）。反向验证 17 项（去 Bearer 遮蔽/单行命令块/折叠引号内空白/非联合类型/取消自动取消/不脱敏 error/旧实例校验/熔断撤销静音/去掉二次消费/去暂停拒绝/去队列预检/回执按 agent 键/熔断谎称布防/去冷却/忽略集重冻/节省不扣占位/去分支清态）各自变红，源码字节级还原。
7. **文档**：`context-trim-design.md`（冷却/忽略集合/`session_tree`/暂停代价）、`mini-subagent-design.md`、`governance-design.md`、`pi-bot-design.md`、`README`（能力说明与测试表 263/19）同步。

### 2026-12-29 · 新增 `context-trim`：早期大工具输出按批微压缩 + 压缩交接提醒

1. **新建 `extensions/context-trim/`**（零模型工具、零外部依赖、不改磁盘会话日志）：`trimmer.ts`（纯 Node，仅依赖 `_shared/core/utf8.ts`）与 `index.ts`（Pi 入口，SDK 仅类型引用；`context` / `session_start` / `session_shutdown` / `session_compact` 钩子 + `/context-trim`）。
2. **按批冻结的 Sticky 水位线**：保护最近 8 条 `toolResult` 原文；更早且文本 `>= 4 KB` 的结果先记为待触发，累计 `>= 32 KiB` 或 `>= 6 条` 时一次性全部冻结；冻结后每轮生成字节级完全一致的占位（只由原文推导，无时间戳/计数），两次批量之间前缀字节稳定。未命中时 `context` 钩子返回 `undefined`（宿主布局不动）；命中时返回新数组（未裁剪项按引用共享，绝不 mutate 输入）。
3. **Head + Tail 占位**：`[context-trim: trimmed <toolName> output (<origBytes>B -> <keptBytes>B; full output remains in session log)]` + 首 300 B/尾 250 B（`isError: true` 放宽到 550/450 B），`clipUtf8Head`/`clipUtf8Tail` 按字节裁剪不切坏中文/emoji；只替换文本块，图片等非文本块原样保留；无 `toolCallId` 时用 `role:toolName:timestamp:bytes:fnv1a#序号` 指纹。
4. **压缩交接提醒**：`session_compact` 清空冻结/待触发集合并计数；自动压缩（`threshold`/`overflow`）累计 `>= 3` 次且有 UI 时 `notify` “本会话已自动压缩 N 次，建议完成当前阶段后 /new 开干净会话”；手动 `/compact` 单独计数不提醒；动态计数不进 `systemPromptOptions.sections`。状态栏仅在新一批冻结时写一次短标 `✂ N 条 −X`。
5. **`/context-trim [status|on|off|now|reset]`**：状态（启用/已裁剪/节省/待触发/压缩次数）、会话级开关（暂停时恢复原文、冻结集保留）、`now` 立即冻结待触发项、`reset` 清空冻结集合。
6. **测试**（新增 7 项，合计 **256/256**，19 个文件，默认与原生 `TEMP` 均全绿）：前缀缓存稳定性与零 mutate、保护窗口/最小字节/双触发、`isError` 预算/UTF-8/图片、指纹、压缩清空与提醒、全子命令与状态栏、四扩展离线 `DefaultResourceLoader` 冷加载 0 报错且零新增工具；`governance.test.ts` 的“扩展互不 import”名单纳入 `context-trim`。反向验证 13 项（原地 mutate、去掉批量阈值/保护窗口/最小字节/错误预算、按字符裁剪、压缩不清空、手动计入自动、`now` 空操作、总是返回消息、每次压缩都提醒、每轮刷状态栏，各自均有测试变红），源码字节级还原。
7. **文档**：新建 [context-trim-design.md](context-trim-design.md)；`README` 将 `context-trim` 升为已实现（目录树、安装示例、能力/限制、测试表）；本日志 3.1 第 1 条标记已解决、3.2 对应行标记已完成。
8. **已挂载验收**：已写入本机 `~/.pi/agent/settings.json`，离线 `DefaultResourceLoader` 实测 11 个扩展全部加载 0 报错，`context-trim` 零新增模型工具、`/context-trim` 命令正常注册。

### 2026-12-29 · P0 同类失败熔断（`shell-guard: retry-break`）+ P1 `mini-subagent` 回执静音与按次消费

1. **P0 共享原语**：新建 `_shared/core/retry-guard.ts`（纯 Node，零 SDK/`typebox`）：`normalizeCommandKey(shell, command)`（`<shell>:<命令>`，空白归一化）；`extractErrorSignature(text)`（首条错误行，否则首行；时间戳/时钟/时长/PID/地址/`file:line:col`/`line N`/**目录前缀**归一为占位符，经 `redact()` 截 160 字符）；`RetryGuard`（同键同签名累计，换错重置为 1；慢失败 = 单次 > 30 s 或 `timedOut` → 阈值 2，否则 3；`recordSuccess`/`reset`；最多 64 键按最久未失败淘汰）。
2. **治理接入**（`_shared/pi/governance.ts`）：每会话挂 `retries: RetryGuard`，与 `polls` 同生命周期；用户 `before_agent_start`、非扩展 `input`、成功非探针 `write`/`edit` 三处重置点同时清空重试账本（TDD 红→绿永不误触）；自动唤醒回合不重置。
3. **`shell-guard/guard-only.ts`**（保持插件无关）：`tool_call` 在 `scopeGuard.mode !== "off"` 且非探针时先查 `retries.check`，命中返回 `[shell-guard:retry-break] 同一命令已连续失败 N 次（阈值 T），错误签名: …。停止盲目重试：先分析根因并修改代码或方案，或向用户汇报外部环境/配置阻塞。`；`confirm` 模式弹 `Shell Guard: 检测到同类命令连续失败`（放行则照常执行并继续记账）；放行调用登记有界 in-flight 表（64），`tool_result` 回填 `isError`/耗时/`timed out` → `recordFailure`/`recordSuccess`；`session_shutdown` 清表；诊断 `diagnostics.record("shell-guard", "retry-break", …)`。
4. **P1 `mini-subagent`**（`manager.ts`/`index.ts`）：`agent_send` 三选一校验（`message`/`max_turns`/`notify_on_exit`）；`running` 态仅传 `notify_on_exit: false` = 实时静音当前轮（不入队、不中断、`spawnView` 可见），`true` 重新布防；`completed`/`resumable` 态仍拒绝裸 `notify_on_exit`。回执按次消费：按 `agent_id` 读到终态（不再要求 `wait_ms`）即 `consumedRunTokens.add(lastRunToken)`；`requestClose` 同时 `notifyOnExit = false` + 消费当前轮（关闭/淘汰/`shutdown` 后不再唤醒父 Agent）；`FollowUpSummary` 新增 `run_token`；`index.ts` 在父 Agent 流式期间（`agent_start`…`agent_end`）暂存回执，`agent_end` 时按 `receiptConsumed()` 投递或丢弃，空闲时立即投递；`agent_send` 描述补充运行中静音。
5. **测试**（`_shared` 14→15、`shell-guard` 59→60、`mini-subagent` 43→45，合计 **249/249**，18 个文件）：`RetryGuard` 单测（三振/慢失败两振/签名归一化/换错与成功重置/上限淘汰/三处重置点）；`[shell-guard:retry-break]` 端到端（三振、超时两振、`write`/`edit` 成功重置不误伤 TDD、失败写入与探针不重置、confirm 放行/拒绝、`mode: off` 只记账、探针不计、`/shell-guard` 诊断计数与脱敏、会话清理、in-flight 上限）；`manager`/`index` 回归（运行中静音/重新布防、无 `wait_ms` 读取终态即消费、暂停态续跑换新 token、关闭即消费并静音、流式期间暂存/消费丢弃/关闭丢弃/静音不投递/会话边界清空）。反向验证 9 项（去掉熔断判定、超时识别、三处重置、无条件消费、实时静音、关闭静音、暂存、消费过滤，各自均有测试变红），源码字节级还原。
6. **文档**：`governance-design.md` 新增 §2.1 与已知限制第 3 条、`shell-guard-design.md` 新增熔断条目与依赖/布局、`mini-subagent-design.md` 更新去重语义与 `agent_send`/`agent_close` 契约、`README` 能力条目与测试表（15/33/5/21，合计 249）。

### 2026-12-29 · `mini-subagent`：实时进度 Widget + `/agents view` 交互式查看器

1. **共享宽度原语归一**：新建 `_shared/core/display.ts`（`displayWidth` / `clipDisplayWidth` / `stripControlSequences`，纯 Node），`pi-bot/dashboard.ts` 删除本地副本改为引用并 re-export（12/12 不变）。
2. **管理器数据面**（`manager.ts`）：`AgentRecord.currentActivity`（`thinking` / `writing` / `idle` / `tool><name> <脱敏摘要>`，由 `turn_start` / `message_update` / `tool_execution_start|end` / `turn_end` 维护）；`summarizeToolArgs()`（Shell 命令只保留程序名，其余经 `redact()`，≤ 60 字符）；`buildTranscript()` + `record.archivedTranscript`（`cleanupChild` 销毁会话前冻结最近 40 条单行脱敏对话）；`subscribe()` / `snapshot()` / `inspectTranscript(id)`；所有 `wakeWaiters` 调用点改为 `changed(record)`（唤醒等待者 + 通知 UI 订阅者），`detachCallbacks()` / `shutdown()` 清空订阅。
3. **展示面**（新文件 `viewer.ts`）：Widget `renderAgentWidget`（最多 4 行活跃/可续跑 + 提示行，全结束返回 `undefined`）；覆盖层 `createAgentsViewerComponent`（数字 Tab 栏窄宽度自动 `…`、元信息行、自动跟随滚动、`k` 行内关闭确认、Esc/q 返回、前导+尾随节流重绘、`dispose()` 退订并清定时器）。
4. **入口**（`index.ts`）：`ensureManager()` 订阅管理器并安装 `setWidget("mini-subagent")`，管理器事件经 80 ms 节流触发 `requestRender`（`unref`，`session_start`/`session_shutdown` 清 Widget + 状态栏）；`/agents view [id]`（别名 `watch`）经 `ctx.ui.custom({ overlay: true })` 打开，无子 Agent 提示 `No subagents`，无 `custom` 宿主降级为 `/agents show`。工具 Schema 与工具数量不变（仍 4 个）。
5. **测试**（`mini-subagent` 37→43，合计 **245/245**，18 个文件，默认与原生 `TEMP` 均全绿）：新增 `viewer.test.ts`（5）；`index.test.ts` +1（Widget 安装/节流刷新/会话结束清理、`/agents view` 覆盖层/`watch` 别名/降级/完成后仍可看冻结转写）。反向验证：去掉 `tool_execution_start` 通知、去掉销毁前冻结、Widget 忽略 `resumable` 均使新测试失败。
6. **文档**：`mini-subagent-design.md` 新增 5.3（数据面/展示面/节流/宽度与脱敏/释放）与布局树、`governance-design.md` 补 `display.ts`、`README`（能力条目、测试表 index 4 / viewer 5 / 合计 245）。

### 2026-12-29 · `mini-subagent`：`max_turns` 实时调限 + 撞限保留会话原地续跑

1. **预算上调**：`defaultMaxTurns` 20→60、硬上限 `maxTurns` 50→100（`agent_spawn` Schema 同步为 `1..100`）。
2. **`agent_send` 扩展入参**：`message` 改为可选，新增 `max_turns?: number`（整数 `1..100`）；两者至少提供一个非空值。
   - `running`：只传 `max_turns` 即实时调高上限——`turn_start` 每轮实时读 `record.maxTurns`，零中断、不重派、不入队；校验 `max_turns >= record.turns`（不传 `message` 时要求 `> record.turns`，否则提示已跑轮次并拒绝）；同时传 `message` 照常入有界队列（max 4）。
   - `completed`：必须传 `message`，可选 `max_turns` 更新下一轮预算（场景 C）。
   - `failed && resumable`（撞限暂停）：先 `slotConflict`，可选更新 `max_turns`，`message` 可省略（默认 `"Continue and complete the remaining work."`），`startRun` 复用原 `record.child` 会话与 worktree，`turns` 清零。
3. **`finishRun` 保留会话**：仅当因管理器自发的 `max_turns` abort 停止（`maxTurnsExceeded && aborted`、`prompt()` 未抛错、未请求关闭）时不走 `completeTerminalCleanup`；状态保持 `failed`，新增 `resumable: true`，`error` 写明 `max_turns exceeded (N); session preserved — call agent_send to continue (optionally with a higher max_turns) or agent_close to discard`。终态立即释放并发槽；`agent_close` / `evictHistory()` / `shutdown()` 仍经 `performClose → cleanupChild` 销毁保留会话（零泄漏）。abort 伴随真实异常时在 `error` 中追加异常文本且不保留；其它失败路径不变（立即销毁、不可续跑）。`/agents list` 对可续跑条目追加 `resumable` 标记。
4. **测试**（`mini-subagent` 32→37，合计 **239/239**，默认与原生 `TEMP` 均全绿）：
   - `manager.test.ts` +4：运行中只传 `max_turns` 不中断并跑完超过旧上限的轮次（含非法值/压低拒绝、`message+max_turns` 入队、等于已跑轮次封顶）；撞限后 `failed`/`resumable`/`disposed === false`/槽释放，`agent_send({ max_turns })` 与显式 `message` 两种原地续跑复用同一 `session`，`completed` 仍要求 `message`；撞限后在 `agent_close`/历史淘汰/`shutdown` 三条路径均 `disposed === true`；普通异常 `failed` 与 abort 伴随异常均立即销毁且 `resumable` 不为 true、`agent_send` 拒绝。
   - `runtime.test.ts` +1（**真实 `AgentSession`**）：测试内起本地 OpenAI 兼容 SSE 桩（前两次返回 `read` 工具调用、第三次挂起等 abort、续跑后返回文本），临时 `agentDir/models.json` 指向它，真实 `ModelRuntime`+`createAgentSession` 跑完整工具循环。验证：真实 `abort()` 后 `prompt()` 正常 resolve、最后一条消息 `stopReason: "aborted"`、`isStreaming === false`、工具表完整；`agent_send({ max_turns: 5 })` 不重派（同一 `session` 对象），续跑作为第 2 条 user 消息追加到同一对话并完成；运行中在 `isStreaming === true` 时调高上限，第 3 轮跑完（旧上限 2 会中止）、无请求被打断；`close all` 后两个真实会话各 dispose 一次。注：真实 loop 被 abort 的第 3 轮也会发 `turn_end`，因此 `turns` 为 3；abort 与第 3 个 HTTP 请求谁先发生是竞态，测试只断言“请求若发出必未完成”。
   - `index.test.ts`：`agent_send` Schema 断言 `required === ["agent_id"]`、`max_turns` 为 `1..100` 整数、`message` 可选，描述含实时调限/可续跑说明。
5. **文档**：`mini-subagent-design.md`（状态图新增 `failed --> running` 原地续跑、保留会话与实时生效规则、`agent_send` 新入参）、`governance-design.md` 第 6 条去掉“`pi-bot` 停用”旧注记（已挂载进本机 `settings.json`）、`README` 测试表（manager 20 / runtime 10 / 合计 239）。

### 2026-12-29 · 三扩展统一治理（`extensions/_shared/core` + `_shared/pi`）与缺陷修复

1. **共享模块两层化**：新建 `_shared/core/{repo-scope,utf8,poll-guard,tool-policy,diagnostics}.ts`（纯 Node 内置模块，零运行时外部依赖）与 `_shared/pi/{governance,prompt-section,capabilities}.ts`（对 SDK 仅 type-only 引用）；共享状态经 `globalThis[Symbol.for("my-pi-extensions.governance.v1")]` 注册表按 `sessionId` 隔离，`session_shutdown` 清理；`_shared/worktree.ts` 改为复用 `repo-scope`。`governance.test.ts` 以静态检查固化边界：`core` 不得 import SDK/`typebox`，`pi` 仅 type-only，无 `index.ts` 桶文件，扩展互不 import，`shell-guard` 规则文件不提其他扩展的工具名。
2. **轮询熔断与自动唤醒**：`PollGuard`（键为工具+目标）对 `shell_task`、`agent_status`、`bot_manage status`、`bot_inbox`、`bot_send wait_ms` 第 2 次指纹不变 `warn`、第 3 次 `break`；同一回合纯短 `sleep` 跨工具累计 >= 30s 亦 `break`；指纹按键序规范化比较（修复键序不同被误判为进展的隐患）。新用户输入、非扩展 `input`、成功 `write`/`edit` 才重置，自动唤醒回合不重置。**仅在唤醒已确认布防时**熔断消息才建议结束回合：`shell_task` 熔断前先 `armNotify(taskId)` 并返回 `wake_armed`。修复 `ShellTasks.wait()` 在终止状态已被 `wait` 结果带回后仍投递 `triggerTurn` followUp 的重复触发。
3. **物理工作树写作用域**：`resolveWorktreeRoot`（最近的含 `.git` 文件/目录的祖先）+ `workScopesOverlap` 取代 `gitCommonDir`，同一仓库的两个 linked worktree 可并行 `edit+none`，父子目录仍互斥；`mini-subagent` 在 spawn/排队投递前经 `readActivePiBotEditScopes()` 无锁探测 pi-bot 编辑 Bot，冲突信息含 `team/bot (cwd …)` 并建议 `isolation: "worktree"` 或 `/bot stop <bot>`。
4. **只读默认拒绝与身份门控**：`evaluateReadonlyTool` 以白名单取代黑名单，未知工具一律拒绝，`bot_*` 按角色限形（只读 `status`、单播无等待等）；pi-bot `discoverIdentity()` 失败或 Worker 实时终端与团队记录不匹配（`verified: false`）时只放行 `read/grep/find/ls`；`fffind/ffgrep` 需来源校验通过。4 个 `bot_*` 工具把 `PiBotError`（`.name/.code` 鸭子识别，跨模块副本兼容）格式化为 `isError` 结构化结果并脱敏。
5. **其他缺陷修复**：pi-bot `startBot` 拒绝以 `agentDir`（遵循 `PI_CODING_AGENT_DIR`）、`PI_BOT_ROOT`、worktree 基目录作为 edit cwd，嵌套仓库按重叠判定；`waitForReply` 由 10ms 轮询改为 `fs.watch` + 250ms `unref` 兜底；`--exclude-tools` 复用 `KNOWN_MUTATING_TOOLS`。shell-guard `getDefaultConfigPath()` 遵循 `PI_CODING_AGENT_DIR`；`sync-sleep` 拦截仅在 `shell_task` 激活时追加改用提示。`mini-subagent` 的 `manager.test.ts` 中“linked worktree 与主仓库冲突”的旧断言改为可并行。
6. **测试**：新增 `governance.test.ts`（14）；`npm test` **234/234 通过**（17 个文件，Node v24.22.3），默认 `TEMP=C:\Users\ADMINI~1\…`（8.3 短路径）与 `realpathSync.native` 长路径下均全绿：

   | 扩展 | 测试文件 | 用例数 |
   |---|---:|---:|
   | `_shared` | 1 | 14 |
   | `shell-guard` | 5 | 59 |
   | `mini-subagent` | 4 | 32 |
   | `pi-bot` | 7 | 129 |
   | **合计** | **17** | **234** |

   顺带消除 8.3 短路径 `TEMP` 下的历史失败：`pi-bot` `manager.test.ts` fixture 将 bot root 与工作目录分离且路径比较改用规范化路径（干净 HEAD 同条件复现失败，已对比验证）；`worktree-integration.test.ts` fixture 改用 `realpathSync.native`。另修复 `diagnostics.ts` `redact()` 的缺陷：ENV 风格变量名的替代项在 `/i` 下会匹配任意普通单词，导致 `isolation: "worktree"`、`wake_armed: true` 等正常诊断文本被误遮蔽，现改为大小写敏感并补回归断言。逐文件覆盖重点见 [README.md](../README.md) 测试表。
7. **文档**：新建 [governance-design.md](governance-design.md)（依赖契约、轮询熔断与自动唤醒、写作用域与无锁探测边界、只读白名单、诊断格式与已知限制）；同步更新 [README.md](../README.md)（修正失效的 `D:/…/pi-extetions` 路径为当前仓库路径、测试表刷新）、[shell-guard-design.md](shell-guard-design.md)、[mini-subagent-design.md](mini-subagent-design.md)、[pi-bot-design.md](pi-bot-design.md) 中与现行实现不符的描述。
8. **评审收口（复审 3 项）**：（P1）`agent_status` 去掉 `!params.wait_ms` 绕过——不传 `wait_ms` 的连查现在同样计入 `PollGuard`（`beginPoll` 对非活跃状态返回空，已完成子 Agent 的 `result_offset` 分页不受影响；`include_log` 首次开启与 `result_offset` 翻页视为新读取），`poll_break` 与 `shell_task`/`pi-bot` 对齐返回 `isError: true`；新增 `index.test.ts` 用例并反向验证（加回绕过即失败）。（P2）工具描述去重：自动唤醒指引仅在 `mini_subagent_policy` 系统提示分区，`agent_spawn` 只留并发与只读槽位规则，`agent_status` 只留 `wait_ms`/分页/自动唤醒简述。（P2）`governance.test.ts` 新增 `pi-bot/dashboard.ts` 传递导入图静态校验；pi-bot `poll()` 透传 `callId` 到 `diagnostics.record`。测试计数 `_shared` 14 / `mini-subagent` 32 / 合计 234；残留子代理 worktree 已清理并复审通过。

### 2026-12-27 · `extensions/pi-bot` Phase 1 + Phase 2 完成

- **完成项**：
  1. **Phase 1A/1B 落地**：零外部依赖实现 `store.ts`（分片 JSON/不可变消息、PID/TTL 僵尸锁回收、Windows `rename` 重试、8 KB 分页、三重防循环与水位线、事件裁剪）、`hc-client.ts`、`herdr-app-client.ts`、`manager.ts`（团队生命周期/重连对账、6 Bot 与同仓写锁护栏、双保险唤醒、权限矩阵、任务 DAG、wait_ms/广播）与 `index.ts`（4 工具 + `/bot` + 状态栏 + Worker 提示词与 Coordinator 去重唤醒）。
  2. **Phase 2 能力**：抽离 `extensions/_shared/worktree.ts` 并保留 `mini-subagent/worktree.ts` 薄重导出；`pi-bot` 支持 `PI_BOT_WT_DIR` 的 `git worktree` 隔离、启动失败回滚、`hc kill -> finished -> hc rm -> cleanupWorktreeAuto` 回收与脏树保留、已停止 Bot 的 `--remove-worktree` 强删；新增严格 snake_case Profile 与确定性 `MEMORY.md` 路径/8 KB UTF-8 安全截断；新增独立 Node v24 终端看板 `dashboard.ts`（三栏、弹窗、确认停用、`hc events` NDJSON + 3s 轮询兜底）并接入 `init_team`/`open_dashboard`/`/bot focus dashboard`。
  3. **离线验证**：新增 dashboard/worktree-integration 与 store/manager/index 的 Phase 2 回归覆盖，`npm test` **186/186 通过**（shell-guard + mini-subagent + pi-bot 全量）。

### 2026-12-27 · `extensions/pi-bot` 审计修复 Batch 2–4

- **完成项**：
  1. **生命周期与启动/关闭状态机**：`TeamFile.status` 增加 `closing` 与 `team_epoch`（旧文件默认 1，`closed` 后重新 `init_team` 递增代次；拒绝 `closing` 团队初始化）；`BotRecord.status` 增加 `cleanup_pending` 与 `instance_id`；`startBot` 写入 `pi_bot_instance` 标签，启动结果未知时按 `hc.ls` 实例标签探测回收，无法确认时保留 `cleanup_pending` 与工作树且绝不 `--force` 强删；`closeTeam` 先原子持久化 `closing` 再排空 `live/starting/cleanup_pending`，确认全部停止后写 `closed`；`reconcileBotsWithHc` 对确认消失的 `cleanup_pending` 收敛为 `stopped`（仅干净树自动清理）。
  2. **实时 Worker 身份复核**：`assertActiveWorkerIdentity` 在每次 Worker 写操作（`start/stop/focus/open_dashboard`、`bot_task create/update`、`bot_send`、`bot_inbox`）复读 `team.json` 与当前 `core_id`/终端/实例 ID/can_spawn/mode，任务锁内复核负责人；`markBotCrashed` 同时校验终端 ID 与实例 ID，旧终端不能完成替换 Worker 的任务或继承权限。
  3. **任务内嵌 `pending_dispatch` 与消息落盘串行化**：`TaskFile` 增加 `dispatch_version`/`pending_dispatch`，在单任务锁内持久化稳定消息 ID/版本后再投递，写入成功才确认；`done` 更新同时收集新解锁任务与未确认的旧 `pending_dispatch`；`sendMessage` 在 `mailboxes/.send.lock` 内串行化并支持 `id/ts_ms` 幂等，广播落盘前统一校验 `max_hops` 与任务预算（超限整批拒绝并写 blocked 告警）；`pruneMailbox` 保护待派发消息。
  4. **readonly 与锁安全加固**：只读 Worker 的 `--exclude-tools` 与 `tool_call` 守卫扩展为 `edit,write,bash,powershell,agent_spawn,agent_send,agent_close,shell_task,codemode`，并禁止只读 Worker 启动 `edit` 子 Bot；默认文件锁 TTL 调整为 `60_000 ms`，`lock_timeout` 详情包含 `holder_pid`/`age_ms`；`.reclaim.lock` 通过 token 校验释放，过期回收锁采用原子 rename 隔离后校验 token 再清理。
  5. **验证与文档**：四套测试补充 Batch 2–4 回归用例；`npm test` **186/186 通过**；独立复审脚本 `review-b657685.mjs`（14/14）、`review-4a450ff.mjs`（5/5）、`extra-4a450ff.mjs`（3/3）全部通过；4 工具序列化 JSON Schema 合计 **2523 bytes UTF-8**（预算 4608）；同步更新 [README.md](../README.md)、[pi-bot-design.md](pi-bot-design.md) 与本维护日志。

### 2026-12-27 · `extensions/mini-subagent` 收口上线与本机 Pi 配置清理

- **完成项**：
  1. **本机 Pi 逐条接入自研扩展**：在 `~/.pi/agent/settings.json` 的 `extensions` 中逐个注册 `extensions/shell-guard/index.ts` 与 `extensions/mini-subagent/index.ts`（确保 `source: "local"`、`origin: "top-level"` 符合 `mini-subagent` 对 `shell-guard` 的路径与来源校验）。
  2. **离线测试与真实加载验收**：在本机 Node `v26.15.1` + Pi `v1.12.0` 下运行 `npm test` **59/59 通过**（含 `mini-subagent` 的 `index`/`manager`/`runtime`/`worktree` 全套测试与 `shell-guard` 测试）；真实会话加载 9 个扩展、0 报错、`shell-guard` 与 `mini-subagent` 工具及命令均正常注册。
  3. **清理残留插件与旧配置**：卸载 `npm:pi-subagents`（删除 `~/.pi/agent/pi-subagents/`、`missions/` 及 `extensionChangelogVersions` 记录）、`npm:pi-deltabox`、`npm:@plannotator/pi-extension`，移除已禁用的 `orca-*.ts` 文件/屏蔽项与旧本地目录 `D:/learning-lessons/pi/extensions`。
  4. **同步文档状态**：更新 [README.md](../README.md)、[mini-subagent-design.md](mini-subagent-design.md) 与本维护日志中的 `mini-subagent` 状态。

### 2026-12-26 · Stage 1：Pi v1.11.0 性能止血、搜索栈校准与扩展去耦合

- **根因排查结论**：
  - 历史长任务本地卡死源于旧 `pi-lens` 每秒 WMI 轮询（单次阻塞事件循环最高 81.9 s）与 `bash` 前后对 `dcom` 同步执行 `git status`（单次 5.8–6.7 s）；停用后新会话冷加载降至 < 1 s。
  - 实时对话慢源于 1M 模型未设提前压缩（两个会话滚到 585k / 326k 且 `compactions = 0`）叠加代理慢上行（Clash `Script.js` 已可对 `opencode.ai` 与 `z.ai` 直连分流）。
- **完成项**：
  1. **`shell-guard` 去耦合收口**：移除对 `pi-lens`、`context-mode`、`cc-safety-net`、`pi-fff` 的引用与文件读取策略提示词，聚焦纯粹的 Shell 执行边界、超时与后台任务；`npm test` 39/39 通过。
  2. **180k 自动压缩落盘**：在 `~/.pi/agent/settings.json` 写入 11 个 1M 级模型的 `compaction.modelOverrides`（区分 `1,000,000 -> 820000` 与 `1,048,576 -> 868576`），保持全局与 `codex` 模型默认 `16384/20000`；清理无用 `contextMode` 段。
  3. **`pi-fff` 实测与兼容性回退**：
     - 在 `dcom`（11,731 文件）实测 FFF 建索引 126 ms、模糊找文件 5 ms（原生 `fd` 1,057 ms）、罕见词 grep 130 ms（原生 `rg` 268 ms），确认保留 `@ff-labs/pi-fff`。
     - 实测发现 `mode: "override"` 会静默忽略原生 `grep` 的 `glob`/`literal`/`ignoreCase` 参数（如 `glob: "*.md"` 仍命中 `pom.xml`），且上游 0.12.1 已默认关闭 `multi_grep`（`PI_FFF_MULTIGREP=1` 才开启）。因此将 `~/.pi/agent/pi-fff.json` 回退为 `mode: "tools-and-ui"`，同时保留 `enableHomeDirScanning: false`、`enableFsRootScanning: false` 与 `defaultTools: ["+grep", "+find"]`。
  4. **MCP 止血**：`~/.pi/agent/mcp.json` 中 `playwright`、`chrome-devtools`、`postgres` 默认设为 `enabled: false`；`stitch` 已由用户手动关闭；不动 `httpProxy` 与 Windows `NO_PROXY`。
  5. **仓库 Git 加速**：`dcom` 本地开启 `core.fsmonitor=true` 与 `core.untrackedCache=true`，验证新建/改名/删除检出正常，`git status --short` 实测 246 ms。
- **文档整理**：合并原有的交接稿、现状报告与剩余功能清单为本单一维护日志。

### 2026-12-25 · `extensions/shell-guard` Phase 1 + Phase 2 落地与集中托管

- **背景**：排查 Pi 执行 `find /` 查找 Maven 依赖阻塞 3 小时 33 分钟的问题，补齐 Shell 执行边界、超时与后台托管能力，并将所有自研扩展统一迁入 `F:\ai-project\my-pi-extentions\extensions\`。
- **完成项**：
  1. **Phase 1（范围保护与分层超时）**：拦截高置信度全盘/盘符/家目录递归扫描（含 Bash `find`/`grep -r`/`rg --files`/`du`/`tree`/`ls -R` 与 PowerShell `Get-ChildItem`/`-Depth`/外部 `rg`），支持 `ctx.cwd` 与路径规范化、跳过 heredoc/here-string；注入分层默认超时（普通 60 s、搜索 30 s、构建/测试 600 s，受 `maxSeconds` 硬上限约束，支持 PowerShell `&` 调用）。
  2. **Phase 2（显式后台 Bash 与交互）**：仅接管显式 `background: true` 或 `yield_time_ms` 的 `bash` 调用（普通同步 `bash` 仍委托 Pi 原生执行器）；提供 `shell_task`（`list`/`status`/`output`/`wait`/`stdin`/`kill`）与 `/bg`（`list`/`status`/`logs`/`send`/`eof`/`kill`/`kill-all`）；支持管道 stdin/EOF、UTF-8 字节上限输出、显式 `notify_on_exit` 唤醒、Windows `taskkill /F /T` 进程树清理与会话关闭幂等回收。
  3. **质量验证**：完成双边评审修复，覆盖 39 项单元测试。

---

## 三、后续需要优化的问题

### 3.1 当前 Pi 运行与配置层面的 5 类短板

1. ~~**缺少轻量微压缩（Micro-compaction）**：Pi 原生只有全量摘要压缩，没有在全量压缩前先清理早期大段 `read`/`bash` 原文的中间层；大输出滞留会加快触碰全量压缩并打断前缀缓存。~~ **已于 2026-12-29 由 `extensions/context-trim/` 解决并已挂载**（按批冻结的 Head+Tail 微压缩，详见 [context-trim-design.md](context-trim-design.md)）；后续随真实会话观察自动压缩频率与缓存命中变化。
2. **缺少轻量单文件结构导航与语义级代码理解**：停用 `pi-lens` 后，阅读 800–2000 行 Java / OpenAPI / SQL / Markdown 缺少一眼看清行号目录的工具；`pi-fff` 的 `definitions_only` 仅靠文本规则近似，无法替代 AST/LSP 的实现类与调用链查询。
3. **缺少 OS 级文件/网络沙箱与细粒度权限表**：`shell-guard` 与 `cc-safety-net` 属于命令层拦截，无法像 OS 沙箱那样硬隔离脚本对仓外文件的间接修改，也缺少按“工具 + 路径 + 命令前缀”持久化的读写审批策略。
4. **大输出截断、双轨搜索与后台范围边界**：
   - 原生 `bash` 仅保留尾部 50 KB，Maven 编译头部首个 `[ERROR]` 容易被尾部连锁堆栈挤出，需额外读取临时日志；
   - `pi-fff` 回退 `tools-and-ui` 后存在原生 `grep`/`find` 与 `ffgrep`/`fffind` 双套搜索工具（原 `pi-subagents` 的 23 工具宽工具面已于 2026-12-27 由 4 工具 `mini-subagent` 替代收敛）；
   - `shell-guard` 后台托管仅覆盖 `bash`，未覆盖 `powershell`。
5. **保留扩展开销、HTTP MCP 代理与告警噪音**：
   - `pi-context-view` 已于 2026-12-29 停用，原 `pi-subagents` 已移除并由进程内 `mini-subagent` 替代；后续仍需观察 `mini-subagent` 多子代理并发时的内存占用；
   - Pi 内置 HTTP MCP 走 Node `undici` 全局 `fetch`，不读 Windows 系统代理，也不支持单服务局部代理；
   - 项目 `.claude/skills/speckit.*` 14 个带 `.` 技能名会在 Pi 启动时刷规范警告（不阻断功能）。

### 3.2 按痛点触发的优化清单（先跑 1 周，不预先堆砌）

| 优先级 | 问题 / 规划能力 | 建议载体 | 触发条件（满足再立项） | 核心边界与验收要求 |
|---|---|---|---|---|
| ~~P1~~ 已完成 | `pi-bot` 多团队总控与已关闭团队可视化管理（Phase 3） | `extensions/pi-bot/`（2026-12-30 已实现） | 团队 `close-team` 后从 `herdr-app` 左侧 Space 消失，难以查看历史任务/事件/保留 worktree 或跨团队启停 | 已实现 `dashboard.ts --all`（`bot:hub` 全局总控）、已关闭团队只读查看、`/bot use|status [team]|close-team [team]|open-dashboard [team|--all]|prune-team <team>|logs|restart`，工具 Schema 体积零增长 |
| ~~P1~~ 已完成 | 早期大工具输出微压缩 | `extensions/context-trim/`（2026-12-29 已实现并挂载） | 新会话仍频繁撞全量压缩，或 `usage.jsonl` 缓存命中率明显下降 | 通过 `context` 钩子按批替换早期超阈值 `toolResult`，不改磁盘日志，不每轮逐条破坏缓存 |
| ~~P1~~ 已完成 | 单文件结构大纲定位 | `extensions/file-outline/`（2026-12-30 已实现并挂载） | 阅读大 Java / SQL / OpenAPI / Markdown 时频繁连续翻页 `read` | 独立只读单工具 `file_outline`、零 npm 依赖、零常驻进程、与 `shell-guard` 零耦合，单次输出 <= 3 KB UTF-8 |
| P1 | 本轮变更追踪与选择性恢复 | `extensions/pi-changes/` | 工作区含人工未提交修改时，需要精确区分 AI 改动并按文件/片段安全回滚 | 不依赖全局 `git stash`；恢复前展示差异并检测并发修改冲突 |
| P1 | 统一权限模式与执行边界 | `extensions/pi-permissions/` | 需要 `readonly`/`workspace`/`trusted`/`custom` 统一审批与跨目录写入控制 | 覆盖 `bash`/`powershell`/`edit`/`write`/MCP/子代理；明确定位为应用层策略检查，不冒充 OS 硬沙箱 |
| ~~P2~~ 已完成 | 大 `bash`/`powershell` 输出 Head+Tail 截断 | `extensions/shell-guard/head-tail.ts`（2026-12-30 已实现） | Maven 构建失败时经常要额外 `read` 临时日志头部找首个 `[ERROR]` | 仅在 Pi 原生超限截断时只读拼入首部 4 KiB 预览 + 首个错误锚点 + 尾部主输出，短输出零改动 |
| P2 | 结构化用户提问 | `extensions/pi-ask-user/` | 多选/单选澄清回合明显偏多 | 复用 `ctx.ui.select/confirm/input`，非交互模式显式失败或确定性降级 |
| P2 | 只读环境与插件健康检查 | `extensions/pi-doctor/` | 扩展继续增多导致配置、工具冲突或加载问题难排查 | 纯只读 `/doctor`，检查加载错误、重复工具、配置冲突，严禁输出任何凭据 |
| P2 | 任务持续执行与会话恢复 | 评估启用 `pi-goal-x` / `/resume-status` | 压缩或换会话后频繁丢失 Speckit 进度与已确认约束 | 复用 Speckit `specs/`、Git 与 `shell-guard` 状态，不建第二套任务库 |
| P2 | 多文件补丁工具 | `extensions/pi-apply-patch/` | 跨文件局部修改调用次数和展示噪声明显偏高 | 与变更追踪和权限检查联动，冲突时整体拒绝或明确报告部分失败 |
| 按需 | `shell-guard` 剩余已知限制增强 | 现有 `extensions/shell-guard/` | 真实暴露对应需求时逐项补齐 | PowerShell 后台托管与 Windows 孤儿子孙进程清扫已于 2026-12-30 完成；剩余按需项：PTY 全屏交互、自动超时转后台、`.worktrees` 的 `grep -R` 强拦截 |
| 按需 | 工具面与保留插件减负 | `settings.json` 开关 | 出现工具误选、长会话变慢或子代理并发内存偏高 | 优先通过配置收敛保留插件或搜索工具面，不叠加新编排层（`pi-subagents` 已于 2026-12-27 移除） |

---

## 四、维护规则

1. **统一目录归属**：所有 Pi 自研扩展源码统一放在 `F:\ai-project\my-pi-extentions\extensions\<name>\`；所有相关文档统一放在 `F:\ai-project\my-pi-extentions\docs\`，不散落到临时目录或其他业务仓库。
2. **文档分层原则**：
   - 总维护日志仅保留 [maintenance-log.md](maintenance-log.md) 一份；每次配置改动、扩展发布或根因修复完成后，在“二、更新记录日志”顶部追加记录，并同步刷新基线与待优化问题。
   - 单个扩展的详细架构与契约设计按 `docs/<extension>-design.md` 归档（当前：[shell-guard-design.md](shell-guard-design.md)、[mini-subagent-design.md](mini-subagent-design.md)、[context-trim-design.md](context-trim-design.md)、[file-outline-design.md](file-outline-design.md)、[pi-bot-design.md](pi-bot-design.md)）；跨扩展共用的治理规则归档于 [governance-design.md](governance-design.md)，新增共享模块须同时补充其静态边界检查。
3. **同步根 README**：新增扩展或变更扩展对外能力、限制与文档入口时，同步更新仓库根 [README.md](../README.md)。
4. **事实与边界纪律**：严格区分“已落盘实测结果”、“待自然观察项”和“规划中项”；文档中不写入任何 API Key、Token、数据库密码或私有订阅地址。
