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
└─ pi-bot/               # 基于 herdr-core (hc) + herdr-app 的多 Bot 联动团队（4 工具 + /bot + 看板）
docs/
├─ governance-design.md  # 三扩展统一治理：依赖契约、轮询/重试熔断、写作用域、只读白名单、诊断格式
├─ shell-guard-design.md
├─ mini-subagent-design.md
├─ pi-bot-design.md
└─ maintenance-log.md    # 总维护日志、当前基线与后续优化清单
```

三扩展共用的治理规则（`_shared/core` 与 `_shared/pi` 的两层依赖契约、轮询熔断与自动唤醒、同类命令连续失败熔断、物理工作树写作用域、只读默认拒绝白名单、诊断格式与已知限制）单独归档于 [governance-design.md](docs/governance-design.md)。

## 当前扩展

| 扩展 | 状态 | 设计文档 | 说明 |
|---|---|---|---|
| [shell-guard](extensions/shell-guard/) | Phase 1 + Phase 2 已实现 | [shell-guard-design.md](docs/shell-guard-design.md) | 全盘扫描保护、分层超时、同步长等待与同类命令连续失败熔断、Bash 后台任务、状态查询、取消与 stdin 交互 |
| [mini-subagent](extensions/mini-subagent/) | 已实现 | [mini-subagent-design.md](docs/mini-subagent-design.md) | 进程内轻量异步子 Agent（4 工具 + `/agents` + 进度 Widget/`/agents view` 实时查看器 + `git worktree` 隔离、运行中静音与回执按次消费，替代 `pi-subagents`） |
| [pi-bot](extensions/pi-bot/) | Phase 1 + Phase 2 已实现 | [pi-bot-design.md](docs/pi-bot-design.md) | 基于 `herdr-core` (`hc`) + `herdr-app` 独立 Space 的多 Bot 联动扩展（4 工具 + `/bot`、分片信箱与任务 DAG、6 Bot 护栏、Profile/MEMORY、`git worktree` 隔离与回收、`dashboard.ts` 终端看板） |
| `context-trim` | 规划中（P1） | [maintenance-log.md](docs/maintenance-log.md) | 早期大工具输出轻量微压缩（基于 Pi `context` 钩子按批替换早期超阈值 `toolResult`，保护前缀缓存、不改磁盘日志） |
| `file-outline` | 规划中（P1） | [maintenance-log.md](docs/maintenance-log.md) | 单文件结构大纲定位（只读单工具、零 npm 依赖、单次输出 <= 3 KB） |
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
- **后台 Bash**：
  - 显式传入 `background: true` 或 `yield_time_ms` 后使用托管执行；普通同步 `bash` 仍委托 Pi 原生执行器。
  - `shell_task` 支持 `list`、`status`、`output`、`wait`、`stdin`、`kill`。
  - `/bg` 支持 `list`、`status`、`logs`、`send`、`eof`、`kill`、`kill-all`。
  - 默认最多 5 个运行中任务、20 个历史任务，每个任务日志最多 8 MiB。
- **交互边界**：stdin 使用普通管道（无 PTY）；仅 `bash` 返回 `running` 后才允许 `notify_on_exit` 唤醒；拦截裸交互式 Shell。

### `shell-guard` 已知限制

- Windows 下父进程 PID 已退出时，`taskkill /T` 无法追踪孤儿子孙进程。
- 不提供 PTY，需要完整终端能力的交互式程序暂不支持。
- 托管命令超时由 Pi `tool_call` 钩子注入；绕过该钩子直接调用工具 SDK 时不会自动读取完整配置。
- 后台任务为会话级；Windows 上若日志被外部进程占用，目录删除会容错跳过。

---

## `mini-subagent` 能力

进程内轻量异步子 Agent（基于 Pi 原生 `createAgentSession()`，适合短生命周期并行检索、局部评审或单次写隔离任务）：

- **4 个工具 + `/agents` 命令**：`agent_spawn`、`agent_send`、`agent_status`、`agent_close`，工具 Schema 总计 < 2 KB，0 个热路径钩子。
- **实时进度 Widget + `/agents view [id]`**：编辑器上方常驻最多 4 行 `● <id> [<status> <turns>/<max_turns>t <elapsed>s] <role> · <activity>`（仅活跃/可续跑时显示，全部结束自动消失）；`/agents view`（别名 `watch`）打开全屏只读查看器——Tab/←→/1–9 切换子 Agent、↑↓/PgUp/PgDn 滚动读实时对话（工具参数已脱敏、会话结束后仍可看冻结记录）、`k` 关闭、Esc 返回。纯事件驱动（管理器事件 + 80 ms 节流），无轮询定时器；无覆盖层能力的宿主自动降级为 `/agents show`。
- **`max_turns` 可控可续**：`agent_send({ max_turns })` 在子 Agent 运行中实时调高上限（零中断、不重派）；撞 `max_turns` 的子 Agent 保留会话（`failed` + `resumable: true`，并发槽立即释放），`agent_send` 原地续跑复用上下文与 worktree；`agent_close`/历史淘汰/`shutdown` 仍会干净销毁。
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
  /bot teams                                            # 列出所有团队（active/closing/closed）、Bot 数、Space 与工作区
  /bot init [team]                                      # 初始化/重建团队与独立 Space（默认 default）
  /bot status                                           # 查看当前团队 Bot、任务与 worktree 状态
  /bot start <name> [--profile <p>] [--role ...] [--readonly] [--worktree] [--model ...] [--thinking ...]
  /bot tasks                                            # 查看任务看板与依赖
  /bot send <name> <message>                            # 发信唤醒指定 Bot（同时重置该 Bot 乒乓熔断）
  /bot inbox                                            # 查看并签收未读消息
  /bot focus <name|dashboard>                           # 聚焦指定 Bot 终端或独立 Space 看板
  /bot stop <name|all> [--remove-worktree]              # 停用 Bot（--remove-worktree 仅限单个 Bot）
  /bot close-team                                       # 停全部 Bot + 关闭独立 Space（别名 /bot destroy）
  ```
- **独立看板（[`extensions/pi-bot/dashboard.ts`](extensions/pi-bot/dashboard.ts)）**：
  - 纯 Node v24 原生 TS，零 `typebox` / Pi SDK 依赖；快捷键 `↑/↓` 选条目、`Tab` 切栏、`f` 聚焦、`k` 二次确认停用、`t` 任务详情、`m` 事件/邮件正文、`r` 刷新、`q` 退出。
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
- Worker 允许调用本机已装的只读工具及（在 `edit` 模式下）`mini-subagent`，高并发团队请留意系统提交内存与模型上下文压缩阈值（建议对 1M 窗口模型在 `settings.json` 配置 `compaction.modelOverrides` 将自动压缩线控制在 ~180k tokens）。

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

当前共 **18 个测试文件、249 项离线测试**（零外部 npm 依赖；Pi 扩展运行时使用 Pi 提供的 SDK 和 TypeScript 加载能力；`pi-bot/dashboard.ts` 为独立 Node v24 原生 TS 进程，不依赖 `typebox` 或 Pi SDK）：

| 扩展 | 测试文件 | 用例数 | 覆盖重点 |
|---|---|---:|---|
| `_shared` | [governance.test.ts](extensions/_shared/__tests__/governance.test.ts) | 15 | 路径规范化与物理工作树写作用域、pi-bot 作用域无锁探测、UTF-8 分页、`PollGuard` 熔断/重置/键序规范化、`RetryGuard` 三振/慢失败两振/签名归一化（时间戳、PID、行列、地址、目录前缀）/换错重置/上限淘汰与三处重置点、只读默认拒绝、诊断脱敏与环形缓冲、提示词分区、能力探测、会话级共享注册表；静态固化两层依赖边界、“扩展互不 import”、`pi-bot/dashboard.ts` 传递导入图零 SDK/`typebox` 运行时依赖；三扩展同进程子集加载共享账本 |
| `shell-guard` | [shell-guard.test.ts](extensions/shell-guard/__tests__/shell-guard.test.ts) | 33 | 无边界扫盘识别、仓库根限制、同步长等待/轮询拦截与跨回合累计、`[shell-guard:retry-break]` 同类命令连续失败熔断（三振/超时两振、换错与成功重置、`write`/`edit` 成功重置不误伤 TDD、confirm 询问、mode off 仍记账、探针不计、诊断计数、会话清理与 in-flight 上限）、分层超时上限、入口钩子、能力感知提示与诊断记录 |
| `shell-guard` | [audit-regressions.test.ts](extensions/shell-guard/__tests__/audit-regressions.test.ts) | 6 | guard-only 纯护栏入口、深度/路径/超时回归 |
| `shell-guard` | [shell-tasks.test.ts](extensions/shell-guard/__tests__/shell-tasks.test.ts) | 14 | 后台任务执行、stdin/EOF、超时与日志上限、进程树回收、熔断时自动布防唤醒 |
| `shell-guard` | [background-hooks.test.ts](extensions/shell-guard/__tests__/background-hooks.test.ts) | 6 | 后台工具延迟初始化、`/bg` 命令、`notify_on_exit` 恰好唤醒一次与 `wait` 消费不重复投递 |
| `shell-guard` | [background.test.ts](extensions/shell-guard/__tests__/background.test.ts) | 1 | Pi 集成加载 `bash`/`shell_task` 与重载清理 |
| `mini-subagent` | [index.test.ts](extensions/mini-subagent/__tests__/index.test.ts) | 5 | 4 工具 + `/agents` 注册、回执在父 Agent 流式期间暂存到 `agent_end` 再按 `run_token` 消费/关闭/静音过滤投递、状态栏清理与同步入参校验、工具描述去重（自动唤醒指引仅在系统提示分区）、`agent_status` 无 `wait_ms` 连查熔断（第 2 次 warn、第 3 次 break 且 `isError`）与已完成分页不受影响、进度 Widget 节流刷新与会话结束清理、`/agents view` 覆盖层/别名/无覆盖层降级 |
| `mini-subagent` | [viewer.test.ts](extensions/mini-subagent/__tests__/viewer.test.ts) | 5 | 工具参数摘要与转写脱敏/单行/上限、`currentActivity` 事件跟踪与订阅通知、会话销毁前冻结 `archivedTranscript`、Widget 显隐/CJK 裁剪、覆盖层切页/滚动/自动跟随/节流重绘/关闭确认/释放、转写行宽度安全 |
| `mini-subagent` | [manager.test.ts](extensions/mini-subagent/__tests__/manager.test.ts) | 21 | 并发槽、排队复用、超时/取消、`wait` 去重、`agent_send` 运行中静音/重新布防、按 `agent_id` 读取终态即消费回执（含暂停态续跑换新 token）、关闭即消费并静音、分页与历史淘汰、物理工作树写作用域与跨 pi-bot 编辑冲突、`max_turns` 实时调限、撞限保留会话原地续跑及关闭/淘汰/`shutdown` 时的销毁、普通失败不可续跑 |
| `mini-subagent` | [runtime.test.ts](extensions/mini-subagent/__tests__/runtime.test.ts) | 10 | 护栏来源校验、白名单设置、隔离运行时、子会话 FFF 与离线冷加载、真实 `AgentSession` 撞 `max_turns` abort 后原地续跑与运行中调限（本地 OpenAI 兼容桩，无外部 API） |
| `mini-subagent` | [worktree.test.ts](extensions/mini-subagent/__tests__/worktree.test.ts) | 4 | detached worktree 创建、子目录映射、干净自动回收与脏树保留 |
| `pi-bot` | [store.test.ts](extensions/pi-bot/__tests__/store.test.ts) | 30 | 分片存储、Windows 文件锁与 `.reclaim.lock`、`.send.lock`、防循环三重守卫、8 KB 分页、Profile/MEMORY、裁剪保护 |
| `pi-bot` | [hc-client.test.ts](extensions/pi-bot/__tests__/hc-client.test.ts) | 14 | `hc` 门控、退出码映射、`status` 归一化、`--force` 禁令、`spawnEvents` NDJSON 流 |
| `pi-bot` | [herdr-app-client.test.ts](extensions/pi-bot/__tests__/herdr-app-client.test.ts) | 6 | 版本门控、原始 argv 构造、窗口不可用降级与参数错误区分 |
| `pi-bot` | [manager.test.ts](extensions/pi-bot/__tests__/manager.test.ts) | 44 | 生命周期状态机（`closing`/`cleanup_pending`/`instance_id`/`team_epoch`）、实时身份复核与 `verified` 门控、6 Bot/写锁、受保护根目录与嵌套仓库拒绝、`waitForReply` 监听降级、双保险唤醒、DAG 与 `pending_dispatch` 幂等派单、广播/`wait_ms`、双重所有权 |
| `pi-bot` | [index.test.ts](extensions/pi-bot/__tests__/index.test.ts) | 13 | 4 工具 Schema 体积（<= 4.5 KB）、`/bot` 全子命令（含 `/bot teams`）、Worker 巡检防重入、只读默认拒绝与身份未确认 `tool_call` 拦截、`PiBotError` 结构化失败关闭 |
| `pi-bot` | [dashboard.test.ts](extensions/pi-bot/__tests__/dashboard.test.ts) | 12 | 三栏视口预算、CJK/ANSI 裁剪、弹窗与邮件正文查看、CSI/SS3 输入解析、错误恢复与流降级 |
| `pi-bot` | [worktree-integration.test.ts](extensions/pi-bot/__tests__/worktree-integration.test.ts) | 10 | 共享 `_shared/worktree.ts` 兼容、启动回滚、失联对账、脏树保留与单 Bot 显式强删 |

## 新增扩展约定

1. 每个扩展放在 `extensions/<name>/`，入口为 `index.ts` 或通过 `package.json` 声明。
2. 优先复用 Pi 原生工具、已装插件和现有项目流程，不重复实现已被覆盖的能力。
3. 新扩展的说明同步写入本 README 的扩展列表，并在 `docs/` 中补充设计、验收和已知限制。
4. 涉及文件修改、命令执行、权限或后台资源的扩展，需要补充正常路径、失败路径和清理路径测试。
