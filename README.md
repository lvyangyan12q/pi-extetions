# my-pi-extentions

Pi coding agent 的本地扩展集合。所有自研扩展源码统一放在 [`extensions/`](extensions/)，共享基础设施放在 [`extensions/_shared/`](extensions/_shared/)，设计方案与维护日志统一放在 [`docs/`](docs/)；由 Pi 全局 `~/.pi/agent/settings.json` 的 `extensions` 直接引用各扩展入口，不需要将扩展复制到 `~/.pi/agent/extensions/`。

## 目录结构

```text
extensions/
├─ _shared/
│  ├─ worktree.ts       # mini-subagent 与 pi-bot 共享的 git worktree 隔离与安全回收模块
│  ├─ core/             # 纯 Node 内置模块的治理原语（repo-scope / utf8 / poll-guard / retry-guard / tool-policy / diagnostics / display）
│  └─ pi/               # Pi SDK 薄适配层（governance 注册表 / prompt-section / capabilities），仅类型引用 SDK
├─ shell-guard/          # Shell 扫盘保护、分层超时与后台 Bash 托管
├─ mini-subagent/        # 进程内轻量异步子 Agent（4 工具 + /agents + worktree）
├─ context-trim/         # 早期大工具输出的按批微压缩 + /context 按需分布查看器（不改磁盘日志）
├─ file-outline/         # 单文件结构大纲定位（只读单工具 file_outline、零依赖、输出 <= 3 KB）
└─ pi-bot/               # 基于 herdr-core (hc) + herdr-app 的多 Bot 联动团队（4 工具 + /bot + 看板）
docs/
├─ governance-design.md  # 三扩展统一治理：依赖契约、轮询/重试熔断、写作用域、只读白名单、诊断格式
├─ shell-guard-design.md
├─ mini-subagent-design.md
├─ context-trim-design.md
├─ file-outline-design.md
├─ pi-bot-design.md
└─ maintenance-log.md    # 总维护日志、当前基线与后续优化清单
```

三扩展共用的治理规则（`_shared/core` 与 `_shared/pi` 的两层依赖契约、轮询熔断与自动唤醒、同类命令连续失败熔断、物理工作树写作用域、只读默认拒绝白名单、诊断格式与已知限制）单独归档于 [governance-design.md](docs/governance-design.md)。

## 当前扩展

| 扩展 | 状态 | 设计文档 | 说明 |
|---|---|---|---|
| [shell-guard](extensions/shell-guard/) | Phase 1 + Phase 2 已实现 | [shell-guard-design.md](docs/shell-guard-design.md) | 全盘扫描保护、分层超时、同步长等待与同类命令连续失败熔断、大输出 Head+Tail 首错锚点保留、Bash/PowerShell 后台任务、Windows 孤儿子进程树清扫、状态查询、取消与 stdin 交互 |
| [mini-subagent](extensions/mini-subagent/) | 已实现 | [mini-subagent-design.md](docs/mini-subagent-design.md) | 进程内轻量异步子 Agent（4 工具 + `/agents` + 进度 Widget/`/agents view` 实时查看器 + `git worktree` 隔离、运行中静音与回执按次消费，替代 `pi-subagents`） |
| [pi-bot](extensions/pi-bot/) | Phase 1–4 已实现 | [pi-bot-design.md](docs/pi-bot-design.md) | 基于 `herdr-core` (`hc`) + `herdr-app` 独立 Space 的多 Bot 联动扩展（4 工具 + `/bot`、分片信箱与任务 DAG、6 Bot 护栏、Profile/MEMORY、`git worktree` 隔离与回收、`dashboard.ts` 单团队与 `--all` 全局 `bot:hub` 看板、`/bot diff|summary|doctor|retry|preset` 验收/自检/重派/预设编排、看板 `d`/`D`/`x` 与告警铃声） |
| [context-trim](extensions/context-trim/) | 已实现 | [context-trim-design.md](docs/context-trim-design.md) | 早期大工具输出轻量微压缩 + `/context`（`/context-view`）按需上下文分布查看器 + `agent_end` 严格 O(1) 真实用量页脚（零每轮扫描、零新增模型工具、不改磁盘日志） |
| [file-outline](extensions/file-outline/) | 已实现 | [file-outline-design.md](docs/file-outline-design.md) | 单文件结构大纲定位（Java/Kotlin、TS/JS、Python、Go、Rust、SQL、OpenAPI、YAML/JSON、Markdown、XML/MyBatis/POM 行号目录，只读单工具 `file_outline`、零 npm 依赖、输出 <= 3 KB UTF-8） |
| `pi-changes` | 规划中（P1） | [maintenance-log.md](docs/maintenance-log.md) | 本轮变更追踪、Diff、检查点与选择性恢复 |
| `pi-permissions` | 规划中（P1） | [maintenance-log.md](docs/maintenance-log.md) | 统一权限模式与执行边界 |
| `pi-ask-user` | 规划中（P2） | [maintenance-log.md](docs/maintenance-log.md) | 结构化用户提问工具 |
| `pi-doctor` | 规划中（P2） | [maintenance-log.md](docs/maintenance-log.md) | 只读环境与插件健康检查 |
| `pi-apply-patch` | 规划中（P2） | [maintenance-log.md](docs/maintenance-log.md) | 多文件补丁工具（与变更追踪、权限检查联动） |

## 安装接入（`~/.pi/agent/settings.json`）

在 `~/.pi/agent/settings.json` 的 `extensions` 中逐条引用各扩展入口即可（按实际仓库路径替换）：

```json
{
  "extensions": [
    "F:/ai-project/my-pi-extentions/extensions/shell-guard/index.ts",
    "F:/ai-project/my-pi-extentions/extensions/mini-subagent/index.ts",
    "F:/ai-project/my-pi-extentions/extensions/context-trim/index.ts",
    "F:/ai-project/my-pi-extentions/extensions/file-outline/index.ts",
    "F:/ai-project/my-pi-extentions/extensions/pi-bot/index.ts"
  ]
}
```

已打开的 Pi 会话执行 `/reload` 即可生效。

---

## `shell-guard` 能力

- **无边界扫描保护**：默认阻断或确认高风险全盘/根目录扫描，以及仓库根目录无深度限制的 `find`/递归 `grep`（含 worktree 与同条命令 `cd` 后扫描），允许模块内或受限深度的搜索、`git grep` 与 `rg`。提示词随当前启用的查询工具切换，优先引导使用 `fffind`/`ffgrep`。
- **同步长等待/轮询拦截**：阻断同步 `sleep`/`Start-Sleep`/`timeout /t` 长等待及循环轮询（单次或累计 ≥30 秒、纯等待累计 ≥15 秒、循环内单次 ≥5 秒或无限循环），放行短退避/预热与引号/heredoc 文本；提示改用 `shell_task` 或结束本轮等待异步唤醒。
- **分层超时**：普通命令默认 60 秒，搜索命令 30 秒，构建/测试命令 600 秒，最大上限 900 秒；用户配置的 `maxSeconds` 作为硬上限。
- **大输出 Head+Tail 截断保留**：当原生 `bash`/`powershell` 输出超限被 Pi 仅留尾部截断（`details.truncation.truncated` + `fullOutputPath`）时，自动只读扫描日志文件前 512 KiB，拼入首部 4 KiB 预览与首个错误锚点（4 KiB / ~25 行，覆盖 Maven `COMPILATION ERROR`、`javac` `cannot find symbol`/`package ... does not exist`、`[ERROR]`/`FAILED`/`Exception` 等）+ 原始尾部，解决多模块 Maven 等构建报错头部被尾部堆栈挤出；系统提示同步禁止对构建/测试命令手拼 `| head`/`| tail`，`find`/`grep` 超时自动附带 `[shell-guard:search-timeout]` 纠偏提示；未截断短输出零改动。
- **后台 Bash / PowerShell 与严格进程树清理**：
  - `bash` 与 `powershell` 均支持显式 `background: true` 或 `yield_time_ms` 托管执行；普通同步调用仍 100% 委托 Pi 原生执行器。
  - `shell_task` 支持 `list`、`status`、`output`、`wait`、`stdin`、`kill`（同时管理 `bash` 与 `powershell` 后台任务）。
  - `/bg` 支持 `list`、`status`、`logs`、`send`、`eof`、`kill`、`kill-all`。
  - Windows 下除 `taskkill /F /T /PID` 快速路径外，父 Shell 提前退出导致 `taskkill /T` 无法追踪时，自动按 `Win32_Process` 不可变 `ParentProcessId` + `CreationDate` 防 PID 复用做 BFS 孤儿子孙进程清扫。
  - 默认最多 5 个运行中任务、20 个历史任务，每个任务日志最多 8 MiB。
- **交互边界**：stdin 使用普通管道（无 PTY）；仅返回 `running` 后才允许 `notify_on_exit` 唤醒；拦截裸交互式 Shell（`bash`/`sh`/`pwsh`/`powershell`/`cmd`）。

### `shell-guard` 已知限制

- Windows 下孤儿进程清扫依赖 `Win32_Process` 父链 + 创建时间窗口；若子进程在清扫前已自行再派生且父链断裂极端场景下仍可能需手动清理。
- 不提供 PTY，需要完整终端能力的交互式程序暂不支持。
- 托管命令超时由 Pi `tool_call` 钩子注入；绕过该钩子直接调用工具 SDK 时不会自动读取完整配置。
- 后台任务为会话级；Windows 上若日志被外部进程占用，目录删除会容错跳过。

---

## `mini-subagent` 能力

进程内轻量异步子 Agent（基于 Pi 原生 `createAgentSession()`，适合短生命周期并行检索、局部评审或单次写隔离任务）：

- **4 个工具 + `/agents` 命令**：`agent_spawn`、`agent_send`、`agent_status`、`agent_close`，工具 Schema 总计 < 2 KB，0 个热路径钩子。
- **实时进度 Widget + `/agents view [id]`**：编辑器上方常驻最多 4 行 `● <id> [<status> <turns>/<max_turns>t <elapsed>s] <role> · <activity>`（仅活跃/可续跑时显示，全部结束自动消失）；`/agents view`（别名 `watch`）打开全屏只读查看器——Tab/←→/1–9 切换子 Agent、↑↓/PgUp/PgDn 滚动读实时对话（工具参数与 `error` 行已脱敏、会话结束后仍可看冻结记录）、`k` 关闭（确认绑定当时选中的 `agent_id`，目标被淘汰则自动取消，不会误关其他子 Agent）、Esc 返回。纯事件驱动（管理器事件 + 80 ms 节流），无轮询定时器；无覆盖层能力的宿主自动降级为 `/agents show`。
- **`max_turns` 可控可续**：`agent_send({ max_turns })` 在子 Agent 运行中实时调高上限（零中断、不重派）；撞 `max_turns` 的子 Agent 保留会话（`failed` + `resumable: true`，并发槽立即释放），`agent_send` 原地续跑复用上下文与 worktree（运行中的 `agent_send` 先校验再提交：已进入暂停流程的子 Agent 拒绝实时提额，被拒调用不留任何状态改动）；`agent_send({ notify_on_exit: false })` 的显式静音不会被 `agent_status` 熔断撤销，熔断提示如实说明已静音；`agent_close`/历史淘汰/`shutdown` 仍会干净销毁。
- **安全与权限边界**：
  - `readonly` 模式强制加载 `cc-safety-net`，无写与 Shell 工具；
  - `edit` 模式强制加载 `shell-guard` + `cc-safety-net`（fail-closed），通过原生前台 `bash` 屏蔽子会话后台任务；
  - 父会话的 `fffind`/`ffgrep` 已启用时，两种模式都由子会话在自己的工作目录初始化 FFF（worktree 使用独立索引），仍保留原生 `grep`/`find` 作为回退；
  - 禁止递归套娃（子会话工具表硬排除 `agent_*`，深度锁死为 1）。
- **`git worktree` 写隔离**：`agent_spawn` 支持 `isolation: "none" | "worktree"`（复用 [`extensions/_shared/worktree.ts`](extensions/_shared/worktree.ts)，环境变量 `PI_MINI_SUBAGENT_WT_DIR`，默认 `<盘符>:\.pi-wt\<6位ID>`）；干净树自动清理，脏树/新 commit/锁定树自动保留并汇报路径，仅单 Agent `remove_worktree: true` 可显式强删。

### `mini-subagent` 已知限制

- 生命周期绑定父会话：父会话退出、切换、`/new` 或 `/reload` 时所有进程内子 Agent 会一并销毁。
- 无独立交互终端，不支持子 Agent 间同级通信（需要常驻终端团队与同级协作时请使用 `pi-bot`）。
- worktree 隔离不支持包含 `.gitmodules` / submodule 的仓库，且不支持自动 merge 或 commit。

---

## `context-trim` 能力

Pi 原生按 `contextWindow - reserveTokens` 触发全量摘要压缩（如本机 1M 模型已调至 280k）；`context-trim` 在它之前加一层轻量中间层，零模型工具、零外部依赖：

- **按批微压缩，保护前缀缓存**：每次 LLM 请求前，只把**保护窗口（最近 8 条 `toolResult`）之外**、文本 `>= 4 KB` 的早期大输出换成首尾占位；候选累计 `>= 32 KiB` 或 `>= 6 条` 才**一次性**冻结一批，且两批之间至少间隔 4 次请求（`>= 128 KiB` 紧急积压除外），冻结后每轮占位字节完全一致（不打爆 KV 缓存）。
- **Head + Tail 保留线索**：普通结果首 300 B + 尾 250 B，失败结果（`isError: true`）首 550 B + 尾 450 B；按字节裁剪且绝不切坏中文/emoji；图片等非文本块原样保留。
- **不改磁盘日志**：只在内存中返回裁剪后的消息（绝不原地修改输入），`/context-trim reset` 后那批条目恢复完整原文并保持不裁剪（直到 `now`/压缩/切换分支）。
- **压缩交接提醒**：`session_compact` 清空冻结集合并计数，自动压缩累计到第 3 次起提醒“建议完成当前阶段后 `/new` 开干净会话”（手动 `/compact` 单独计数、不提醒）；`/tree` 切换分支时清空全部会话态（`/fork` 由 `session_start` 全量重置）。
- **安静的状态栏**：仅在新一批冻结或 `/context-trim now` / `off → on` 后的下一次请求显示短标 `✂ N 条 −X`，稳定后不刷屏。
- **按需上下文分布查看器（`/context` / `/context-view` / `/context-trim view`）与 O(1) 用量页脚**：`agent_end` 仅读取 `message_end` 缓存的单条最新有效 assistant `usage` 与 `ctx.model.contextWindow`（O(1)、绝不每轮调用 `ctx.getContextUsage()` 或扫描分支），在页脚展示 `ctx <used>/<trigger> · CH <pct>%`；`/context`（别名 `/context-view`）按需校准真实 `usage`、缓存命中率、分类占比与脱敏 Top-10 大输出，支持 TUI 交互覆盖层（`t` 立即冻结、`r` 刷新、Esc/q 退出），无 `ui.custom` 宿主自动降级为文本报告。
- `/context-trim [status|view|on|off|now|reset]`：查看状态/打开分布视图/当前会话开关（暂停时统计归零但持续刷新候选）/`now` 立即冻结/`reset` 清空冻结集合。

### `context-trim` 已知限制

- Pi 在首次改动消息时会一次性重排系统消息（宿主行为），这是每批次冻结的一次性代价；之后前缀保持稳定。
- `off` 后已裁剪条目立刻回到上下文（占用回涨）；Pi 正常压缩判断优先使用模型返回的实际 `usage`，仅无 `usage` 时的估算回退与原生摘要压缩读取原始会话日志，不受请求期裁剪影响。只统计最近一次请求里的候选；`now` 作用于该快照识别到的早期大输出。设计与常量见 [context-trim-design.md](docs/context-trim-design.md)。

---

## `file-outline` 能力

单文件只读结构大纲定位（替代阅读大文件时反复翻页 `read`，零外部 npm 依赖、零常驻进程、与 `shell-guard` 零耦合）：

- **单工具 `file_outline`（Schema < 700 B）**：输入 `path`（可选 `offset`/`limit`/`max_depth`/`kind`），返回带精确行号区间（`Lstart-Lend`）的结构目录，单次输出严格控制在 **<= 3 KB UTF-8**。
- **多语言与业务文件覆盖**：Java/Kotlin（含 Spring `@RestController`/`@RequestMapping`/`@GetMapping` 等路由与嵌套类）、TS/JS、Python、Go、Rust、SQL（`CREATE`/`ALTER`）、OpenAPI YAML/JSON（路径/方法/summary/schemas）、通用 YAML/JSON（仅键名不露配置值）、Markdown（跳过围栏代码块的章节起止行）、XML（MyBatis `*Mapper.xml` 与 Maven `pom.xml`）。
- **安全边界**：拒绝目录、缺失文件、二进制（含 NUL 字节）与超 2 MiB 文件；支持超限时 `offset` 分页与 `max_depth=0` 仅看顶层。

---

## `pi-bot` 能力

基于 **`herdr-core` (`hc` >= 0.1.23) + `herdr-app` (>= 0.1.21)** 的多 Bot 常驻终端团队扩展（不兼容旧版 0.9.x TUI `herdr`）：

- **运行模型**：
  - 主 Pi（Coordinator）须运行在 `herdr-core` 托管终端内（存在 `HC_TERMINAL_ID` 与 `HC_TERMINAL_SOCKET`）；非 `hc` 环境可零报错冷加载，仅在执行控制动作时 fail-closed 拒绝。
  - 每个活跃团队在 `herdr-app` 自动创建独立 Space **`bot:<team>`**（含独立 Node v24 终端看板 `control` tab 与各 Bot 终端 tab）；无 GUI 窗口时自动降级为 headless 模式继续工作。
- **4 个工具（总 Schema 2,523 B UTF-8 <= 4.5 KB）**：
  - `bot_manage`：`init_team`、`start`、`stop`、`status`、`focus`、`open_dashboard`、`close_team`
  - `bot_task`：`create`、`list`、`get`、`update`（支持 `depends_on` DAG 依赖、前置完成后自动解锁并基于 `pending_dispatch` 幂等派发下游）
  - `bot_send`：单发 / Coordinator 广播（`to: "all"`）/ Coordinator `wait_ms` 等回信，内置三重防循环守卫（单线程 `max_hops=6`、单任务 `24` 条预算、点对点 4 来回乒乓熔断）与团队 `.send.lock` 串行预检
  - `bot_inbox`：<= 8 KB UTF-8 分页读信、`body_offset` 续读、按返回签收 `read/<member>.json`
- **`/bot` 斜杠命令**：
  ```text
  /bot teams                                            # 列出所有团队（active/closing/closed）、Bot/异常/任务/脏 worktree 汇总
  /bot use <team>                                       # 切换当前 Coordinator 活跃团队并重建 watcher 与状态栏
  /bot init [team]                                      # 初始化/重建团队与独立 Space（默认 default）
  /bot status [team]                                    # 查看当前或指定团队（含历史已关闭团队）Bot、任务与 worktree 状态
  /bot start <name> [--profile <p>] [--role ...] [--readonly] [--worktree] [--model ...] [--thinking ...]
  /bot restart <name> [--team <t>]                      # 安全收敛并原位重启 Bot（保留角色/模式/配置并自动续接未完成任务）
  /bot logs <name> [lines] [--team <t>]                 # 脱敏只读查看指定 Bot 终端屏幕日志
  /bot tasks                                            # 查看任务看板与依赖
  /bot diff <name> [--team <t>]                         # 只读查看指定 Bot 的工作树/目录变更摘要（已脱敏）
  /bot summary [team]                                   # 只读汇总团队 Bot、任务状态、产出物与 worktree 状态
  /bot doctor [team]                                    # 只读巡检团队健康状况（异常 Bot/阻塞任务/积压/脏树/Space）与修复命令
  /bot retry <task_id> [--assignee <name>] [--team <t>] # 重置阻塞/取消或孤儿 in_progress 任务并重新派发（需 live 属主）
  /bot preset [list | <name> [--team <t>]]              # 列出或幂等启动预设团队（内置 dev-pair / review-squad 及 ~/.pi/bots/presets/*.json）
  /bot send <name> <message>                            # 发信唤醒指定 Bot（同时重置该 Bot 乒乓熔断）
  /bot inbox                                            # 查看并签收未读消息
  /bot focus <name|dashboard>                           # 聚焦指定 Bot 终端或独立 Space 看板
  /bot open-dashboard [team|--all]                      # 打开指定团队看板（已关闭团队只读打开）或全局 bot:hub（--all）总控看板
  /bot stop <name|all> [--remove-worktree]              # 停用 Bot（--remove-worktree 仅限单个 Bot）
  /bot close-team [team]                                # 停全部 Bot + 关闭独立 Space（别名 /bot destroy）
  /bot prune-team <team>                                # 安全删除已关闭且无残留/脏 worktree 的团队目录
  ```
- **独立看板（[`extensions/pi-bot/dashboard.ts`](extensions/pi-bot/dashboard.ts)）**：
  - 纯 Node v24 原生 TS，零 `typebox` / Pi SDK 依赖；支持单团队（`--team <team>`，`--readonly`）与全局多团队总控（`--all`，`bot:hub` Space，顶部 Teams 栏支持 `[`/`]` 与 `1–9` 跨团队切换，已关闭团队自动只读保护）；快捷键 `↑/↓` 选条目、`Tab` 切栏、`f` 聚焦、`l` 整块脱敏日志弹窗、`d` 只读 Diff 弹窗、`D` 只读 Doctor 巡检弹窗、`k` 二次确认停用、`R` 二次确认原位重启、`x` 绑定 `team+epoch+version` 二次确认重试任务、`t` 任务详情、`m` 事件/邮件正文、`r` 刷新、`q` 退出；顶栏展示 `⚠ N alerts` 告警徽标，并在同团队刷新告警数升高时触发单次 `\x07` 提示音。
- **工作区、状态目录、Profile 与长期记忆**：
  - **Bot 工作区**：默认与主 Pi 共用 `cwd`；开启 `--worktree` 时在同盘符仓外建独立副本（默认 `<盘符>:\.pi-wt\<6位ID>`，可用 `PI_BOT_WT_DIR` 覆盖）。
  - **状态目录**：默认 `~/.pi/bots/`（可用 `PI_BOT_ROOT` 覆盖，自动经 `pi_bot_root` 标签透传给 Worker），含 `teams/<team>/`、`profiles/<profile>.json`（严格 `snake_case`）与 `memory/`（`MEMORY.md` 启动自动注入，超 8 KB 按 UTF-8 截断）。
- **核心护栏**：
  - 每团队最多 **6 个活跃 Bot**（含 `starting`/`cleanup_pending`）；同仓无 worktree 最多 **1 个 `edit` Bot**。
  - `--readonly` Bot 在 CLI 参数（`--exclude-tools`）与运行时 `tool_call` 双层禁用 `edit`、`write`、`bash`、`powershell`、`agent_spawn`、`agent_send`、`agent_close`、`shell_task`、`codemode`，且禁止拉起 `edit` 子 Bot。
  - 永不使用 `hc send --force`；双重归属校验（`core_id` + `instance_id` + `pi_bot_managed`/`pi_bot_team`/`pi_bot_name`）防误杀非托管终端；脏 worktree 永不自动强删；启动响应丢失或 `kill` 失败进入 `cleanup_pending` 保留现场并允许 `stop`/`close-team` 重试收敛。

### `pi-bot` 已知限制

- 仅支持 `herdr-core` (`hc` >= 0.1.23) + `herdr-app` (>= 0.1.21)，不兼容旧版独立 TUI `herdr` (0.9.x)。
- 文件锁为无外部依赖的用户态锁文件（默认 60s TTL + `.reclaim.lock` Token 化回收），单进程长时间挂起超过 TTL 时无内核级 fencing 保证。
- Worker 允许调用本机已装的只读工具及（在 `edit` 模式下）`mini-subagent`，高并发团队请留意系统提交内存与模型上下文压缩阈值（建议对 1M 窗口模型在 `settings.json` 配置 `compaction.modelOverrides` 提前压缩，例如本机已设为 280k 触发线 `reserveTokens=720000` / `keepRecentTokens=12000`）。

完整维护记录、当前基线与后续优化清单见 [维护日志](docs/maintenance-log.md)；三扩展共用的治理规则见 [governance-design.md](docs/governance-design.md)。

---

## 开发与验证

在仓库根目录运行全量离线测试：

```text
npm test
```

单独运行某个测试文件：

```text
node --test extensions/pi-bot/__tests__/manager.test.ts
```

当前共 **20 个测试文件、286 项离线测试**（零外部 npm 依赖；Pi 扩展运行时使用 Pi 提供的 SDK 和 TypeScript 加载能力；`pi-bot/dashboard.ts` 为独立 Node v24 原生 TS 进程，不依赖 `typebox` 或 Pi SDK）：

| 扩展 | 测试文件 | 用例数 | 覆盖重点 |
|---|---|---:|---|
| `_shared` | [governance.test.ts](extensions/_shared/__tests__/governance.test.ts) | 17 | 路径规范化与物理工作树写作用域、pi-bot 作用域无锁探测、UTF-8 分页、`PollGuard` 熔断/重置/键序规范化、`RetryGuard` 三振/慢失败两振/签名归一化（时间戳、PID、行列、地址、目录前缀）/引号内空白保留（含 PowerShell 反引号转义）的命令键/判别联合 `RetryCheck`/换错重置/上限淘汰与三处重置点、只读默认拒绝、诊断脱敏（`Bearer`/`Bearer token-*`/`Authorization: Bearer`/未闭合引号/O(n) 多行命令块与 `<<EOF`/`<<'EOF'` heredoc/`redactMultiline` 整块脱敏并清控制符）与环形缓冲、提示词分区、能力探测、会话级共享注册表；静态固化两层依赖边界、“扩展互不 import”、`pi-bot/dashboard.ts` 传递导入图零 SDK/`typebox` 运行时依赖；三扩展同进程子集加载共享账本 |
| `shell-guard` | [shell-guard.test.ts](extensions/shell-guard/__tests__/shell-guard.test.ts) | 34 | 无边界扫盘识别、仓库根限制、同步长等待/轮询拦截与跨回合累计、`[shell-guard:retry-break]` 同类命令连续失败熔断、大输出 Head+Tail 截断预览与首个错误锚点（短输出零改动）、分层超时上限、入口钩子、能力感知提示与诊断记录 |
| `shell-guard` | [audit-regressions.test.ts](extensions/shell-guard/__tests__/audit-regressions.test.ts) | 6 | guard-only 纯护栏入口、深度/路径/超时回归 |
| `shell-guard` | [shell-tasks.test.ts](extensions/shell-guard/__tests__/shell-tasks.test.ts) | 15 | 后台任务执行、stdin/EOF、超时与日志上限、进程树回收、Windows 父进程提前退出后的孤儿子孙进程清扫、熔断时自动布防唤醒 |
| `shell-guard` | [background-hooks.test.ts](extensions/shell-guard/__tests__/background-hooks.test.ts) | 7 | 后台工具延迟初始化、`bash` 与 `powershell` 后台执行与裸交互式 Shell 拦截、`/bg` 命令、`notify_on_exit` 恰好唤醒一次与 `wait` 消费不重复投递 |
| `shell-guard` | [background.test.ts](extensions/shell-guard/__tests__/background.test.ts) | 1 | Pi 集成加载 `bash`/`powershell`/`shell_task` 与重载清理 |
| `mini-subagent` | [index.test.ts](extensions/mini-subagent/__tests__/index.test.ts) | 7 | 4 工具 + `/agents` 注册、回执按 `agent_id:run_token` 在父 Agent 流式期间暂存到 `agent_end` 再按消费/关闭/静音过滤投递（含 worktree 刷新期间队列 #2 完成时的端到端只发未消费 #1 一次不重复唤醒 #2）、状态栏清理与同步入参校验、工具描述去重、`agent_status` 无 `wait_ms` 连查熔断（显式静音如实措辞且不建议 `end your turn`）与已完成分页不受影响、进度 Widget 节流刷新与会话结束清理、`/agents view` 覆盖层/别名/无覆盖层降级 |
| `mini-subagent` | [viewer.test.ts](extensions/mini-subagent/__tests__/viewer.test.ts) | 6 | 工具参数摘要与转写脱敏/单行/上限、`currentActivity` 事件跟踪与订阅通知、会话销毁前冻结 `archivedTranscript`、Widget 显隐/CJK 裁剪、覆盖层切页/滚动/自动跟随/节流重绘/关闭确认绑定 `agent_id`（目标淘汰自动取消、`y` 不误关新首项）/`error` 行脱敏/释放、转写行宽度安全 |
| `mini-subagent` | [manager.test.ts](extensions/mini-subagent/__tests__/manager.test.ts) | 22 | 并发槽、排队复用、超时/取消、`wait` 去重、`agent_send` 运行中静音/重新布防（显式静音不被熔断撤销）、先校验后提交零脏写与暂停中拒提额、按 `agent_id` 读取终态即消费回执（含 await 期间完成、切入新一轮时回滚预消费标记与暂停态续跑换新 token）、关闭即消费并静音、分页与历史淘汰、物理工作树写作用域与跨 pi-bot 编辑冲突、`max_turns` 实时调限、撞限保留会话原地续跑及关闭/淘汰/`shutdown` 时的销毁、普通失败不可续跑 |
| `mini-subagent` | [runtime.test.ts](extensions/mini-subagent/__tests__/runtime.test.ts) | 10 | 护栏来源校验、白名单设置、隔离运行时、子会话 FFF 与离线冷加载、真实 `AgentSession` 撞 `max_turns` abort 后原地续跑与运行中调限（本地 OpenAI 兼容桩，无外部 API） |
| `mini-subagent` | [worktree.test.ts](extensions/mini-subagent/__tests__/worktree.test.ts) | 4 | detached worktree 创建、子目录映射、干净自动回收与脏树保留 |
| `context-trim` | [context-trim.test.ts](extensions/context-trim/__tests__/context-trim.test.ts) | 11 | 前缀缓存稳定性、保护窗口/最小字节/双触发、最小批间隔冷却合并与 128 KiB 紧急通道、`reset` 保留原文不回冻、`session_tree` 清态、节省字节扣除完整占位、`isError` 更大预算、UTF-8/图片/无 ID 哈希指纹、`session_compact` 提醒、`/context-trim` 全子命令、`/context`（`/context-view` 别名）分布与覆盖层、`agent_end` 严格 O(1) 用量页脚（零 `getContextUsage` 调用与 Proxy 零扫验证）、四扩展离线冷加载 0 报错 |
| `file-outline` | [file-outline.test.ts](extensions/file-outline/__tests__/file-outline.test.ts) | 5 | Java/Spring 路由与嵌套类、TS/JS/Python/Go/Rust、SQL/OpenAPI/通用 YAML 不漏配置值/Markdown 跳过代码围栏/MyBatis XML、严格 <= 3 KB UTF-8 上限与分页/深度/类别过滤及二进制/超限拒绝、Pi 离线冷加载 0 报错与极简 Schema |
| `pi-bot` | [store.test.ts](extensions/pi-bot/__tests__/store.test.ts) | 30 | 分片存储、Windows 文件锁与 `.reclaim.lock`、`.send.lock`、防循环三重守卫、8 KB 分页、Profile/MEMORY、裁剪保护 |
| `pi-bot` | [hc-client.test.ts](extensions/pi-bot/__tests__/hc-client.test.ts) | 14 | `hc` 门控、退出码映射、`status` 归一化、`--force` 禁令、`spawnEvents` NDJSON 流 |
| `pi-bot` | [herdr-app-client.test.ts](extensions/pi-bot/__tests__/herdr-app-client.test.ts) | 6 | 版本门控、原始 argv 构造、窗口不可用降级与参数错误区分 |
| `pi-bot` | [manager.test.ts](extensions/pi-bot/__tests__/manager.test.ts) | 51 | 生命周期状态机、实时身份复核与 `verified` 门控、6 Bot/写锁、受保护根目录拒绝、`waitForReply`、DAG 与幂等派单、广播/`wait_ms`、双重所有权；Phase 3 `useTeam` / `openHubDashboard` / `openClosedTeamDashboard` / `pruneTeam` 脏树保护 / `readBotLogs` 整块脱敏 / `restartBot` 恢复续接；Phase 4 `inspectBotDiff` / `summarizeTeam` / `diagnoseTeam` 只读验收自检、`retryTask` 与解锁派发 `markTaskDispatchBlocked` 统一恢复及定向重置、`listPresets`/`applyPreset` 严格校验与 `cwd` 一致性幂等 |
| `pi-bot` | [index.test.ts](extensions/pi-bot/__tests__/index.test.ts) | 14 | 4 工具 Schema 体积（<= 4.5 KB）、`/bot` 全子命令（含 Phase 3/4 `diff`/`summary`/`doctor`/`retry`/`preset` 参数校验）、Worker 巡检防重入、只读默认拒绝与身份未确认 `tool_call` 拦截、`PiBotError` 结构化失败关闭 |
| `pi-bot` | [dashboard.test.ts](extensions/pi-bot/__tests__/dashboard.test.ts) | 16 | 三栏视口预算、CJK/ANSI 裁剪、弹窗与邮件正文查看、CSI/SS3 输入解析、错误恢复与流降级；Phase 3 `--all` 多团队总控切队、已关闭团队只读保护、`l` 整块脱敏日志弹窗与 `R` 确认重启；Phase 4 `d` Diff、`D` Doctor、`x` 绑定版本确认重试、单调刷新序号（无饥饿且防跨队/乱序回退）、`⚠ N alerts` 徽标与防误响单次 `\x07` 铃声 |
| `pi-bot` | [worktree-integration.test.ts](extensions/pi-bot/__tests__/worktree-integration.test.ts) | 10 | 共享 `_shared/worktree.ts` 兼容、启动回滚、失联对账、脏树保留与单 Bot 显式强删 |

## 新增扩展约定

1. 每个扩展放在 `extensions/<name>/`，入口为 `index.ts` 或通过 `package.json` 声明。
2. 优先复用 Pi 原生工具、已装插件和现有项目流程，不重复实现已被覆盖的能力。
3. 新扩展的说明同步写入本 README 的扩展列表，并在 `docs/` 中补充设计、验收和已知限制。
4. 涉及文件修改、命令执行、权限或后台资源的扩展，需要补充正常路径、失败路径和清理路径测试。
