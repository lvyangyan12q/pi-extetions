# `pi-bot` 架构设计与实施规范（`herdr-core` + `herdr-app`）

> 状态：Phase 1 + Phase 2 已实现；离线测试全部通过（`npm test` 186/186，`shell-guard` + `mini-subagent` + `pi-bot`）  
> 目标源码目录：`extensions/pi-bot/`（共享 worktree 模块抽离至 `extensions/_shared/worktree.ts`）  
> 运行基线：Windows、Node.js v24+、`@earendil-works/pi-coding-agent@1.12.0`、`herdr-core`（`hc` `>= 0.1.23`）、`herdr-app`（`>= 0.1.21`）；主 Pi（Coordinator）运行在 `herdr-core` 托管终端内（存在 `HC_TERMINAL_ID` 与 `HC_TERMINAL_SOCKET`）。  
> 范围边界：本扩展仅对接 `herdr-core`（`hc`）与 `herdr-app`，不兼容旧版独立 TUI 复用器 `herdr`（0.9.x）。

---

## 1. 问题背景、目标与备选方案

### 1.1 问题背景与目标（Problem Statement & Goals）

仓库现有的 [mini-subagent](mini-subagent-design.md) 将子 Agent 作为父 Pi 进程内的轻量内存会话（`createAgentSession()`）运行，适合短生命周期的并行检索、局部评审或单次写隔离任务，但无法满足以下高频多角色协作场景：

1. **过程不可直接接管**：`mini-subagent` 无独立交互终端，当子 Agent 陷入复杂调试、需要人工查看完整终端历史或直接键入指令接管时，只能看截断摘要或关闭重建。
2. **生命周期绑定父会话**：父 Pi 重载、退出或切换会话时，所有内存子 Agent 必须销毁，无法维持跨会话的常驻角色团队（如固定 `coder` / `reviewer` / `tester`）。
3. **不支持同级协作**：`mini-subagent` 仅支持父子通信（`agent_spawn` / `agent_send` / `agent_status` / `notify_on_exit`），同级子 Agent 之间不能直接交接补丁、互审或跟踪共享任务状态。

| 对比维度 | `mini-subagent`（已有） | `pi-bot`（本方案） |
|---|---|---|
| 角色定位 | 同进程内存子 Agent（支持多轮 `agent_send` 复用、无独立终端） | `herdr-core` 托管、`herdr-app` 独立 Space 可视化的常驻 Bot 团队 |
| 运行载体 | 同进程 `createAgentSession()` | `herdr-core`（`hc`）持久终端中运行的交互式 `pi` 进程 |
| 通信方式 | 父 ↔ 子（`agent_spawn` / `agent_send` 派发，子通过 `notify_on_exit` 与 `agent_status` 回传） | Coordinator 主导 + Bot 间点对点结构化信箱通信，围绕团队任务协作 |
| 可观测与人工介入 | `agent_status` / `/agents` 摘要 | `herdr-app` 独立 `bot:<team>` Space + 管理看板，支持 `agent.focus` 切入任意 Bot 终端接管 |
| 持久化与存活 | 纯内存，父会话退出/重载时清理 | 本地分片纯文本文件持久化团队/任务/不可变单消息信箱，按路径隔离 Bot Profile 与 `MEMORY.md`；Worker 经 `--outlive-parent` 脱离父会话存活 |

与 [maintenance-log.md](maintenance-log.md) 约束的对齐说明：`pi-bot` 定位为按需启用的团队协作扩展，不替代 `mini-subagent` 的轻量单任务分工；其本地 `tasks/` 目录仅用于多 Bot 运行期派单与状态同步，不替代仓库级 Speckit `specs/` 或 `@juicesharp/rpiv-todo`。

**首版可度量目标（Goals）**：

- **G1**：Coordinator 可在 1 条工具调用内创建团队 Space（或在 `herdr-app` 关闭时降级为纯 `hc` 后台模式）并启动独立交互式 Pi Bot。
- **G2**：多进程并发读写团队状态、任务与信箱时，在 Windows NTFS 下通过文件分片 + 不可变单消息文件 + 带 PID/TTL 僵尸锁回收与 `EPERM`/`EBUSY` 重试的原子写协议，避免锁死与撕裂写，同时保持纯文本可直接查看与调试。
- **G3**：Worker 无论处于 `idle`、`done`、`working` 还是受 `draft_wait`/OSC 7501 延迟影响，未读消息均可可靠送达且不覆盖人工输入草稿、不绕过 `blocked` 审批弹窗。
- **G4**：Coordinator 重启后可重新附着（re-attach）`--outlive-parent` 存活的 Bot，并安全回收 `git worktree`（脏树/新提交/忽略产物/锁定树一律保留）。
- **G5**：全部核心模块与工具面提供零外部依赖的 `npm test` 离线测试（覆盖正常、异常、竞态与清理路径）。

### 1.2 核心设计决策

1. **全量 4 工具 + 看板 + 画像/记忆范围**：提供 `bot_manage`、`bot_task`、`bot_send`、`bot_inbox` 4 个模型工具、`/bot` 人工命令、Phase 2 终端看板 `dashboard.ts`，以及 `profiles/<profile>.json` 与 `MEMORY.md` 持久化，按增量阶段（Phase 1A → 1B → 2）交付。
2. **双层控制面（`herdr-core` + `herdr-app`）**：
   - `herdr-core`（CLI 为 `hc`）是后台终端运行时：管理持久 PTY 进程，通过 OSC 7501 终端转义序列自动识别交互式 Agent 状态（文档契约枚举：`idle`、`working`、`done`、`blocked`、`error`；本机 `hc ls` 已实测输出 `agent: "pi", status: "idle"`）。
   - `herdr-app` 是连接 `herdr-core` 的桌面 GUI 客户端：通过 `herdr-app do ...` 管理 Space、Tab、Pane 与焦点；当桌面窗口未打开时，GUI 动作跳过并明确上报降级状态，`hc` 编排与本地文件数据面继续工作。
3. **分片纯文本文件 + 不可变消息存储（`2B`）**：放弃全局共享可变文件（移除 `terminals.json` 与全局 `tasks.json`/`events.jsonl` 并发追加），改用按任务分片的 `tasks/<task_id>.json`、每条消息独立不可变文件 `mailboxes/<member>/<ts_ms>_<id>.json`、按成员单写者的已读索引 `read/<member>.json`，配合带 PID 存活校验/TTL 僵尸锁回收与 Windows `rename` `EPERM`/`EBUSY` 退避重试的轻量每文件锁协议；零外部依赖且纯 JSON 可直接人工排障。
4. **基于 `herdr-core` 的双保险唤醒机制**：
   - 发送方投递至 Worker 时，按 `hc get` 实时状态显式区分 `idle`（`hc send --if idle`）与 `done`（不加 `--if idle` 的 `hc send`），**所有调用一律禁止 `--force`**；`working` 不注入按键，交由 Worker 的 `agent_end` 钩子拾取。
   - 每个 Worker 内置低频空闲巡检兜底（5 s），关闭 OSC 7501 状态滞后与 `draft_wait` 延迟导致的丢唤醒窗口。
5. **应用层权限边界与嵌套策略**：禁止非授权 Worker 通过 `bot_manage` 递归创建/销毁 `pi-bot` 团队成员；**允许** Worker 正常使用全局已装的 `mini-subagent` 作为局部辅助（并在第 5.2 节明示嵌套并发放大上限）。
6. **共享 `worktree` 模块与严格 `herdr-core` 门控**：在 Phase 2 将 `extensions/mini-subagent/worktree.ts` 抽离至 `extensions/_shared/worktree.ts`（参数化目录覆盖环境变量）；控制动作严格校验主 Pi 位于 `herdr-core` 托管终端内（`HC_TERMINAL_ID` + `HC_TERMINAL_SOCKET` + `hc server status`）。

### 1.3 首版非目标（Non-Goals）

- **不兼容旧版 `herdr` TUI 复用器（0.9.x）**：不读取 `HERDR_ENV`/`HERDR_PANE_ID`，不调用 `herdr workspace/tab/pane/agent/notification`。
- **不新建 Web 前端或常驻 HTTP 服务**：看板直接运行在终端或后续 `herdr-app` 原生 JS Mod 中。
- **不提供 OS 级文件系统/进程沙箱**：第 5 节护栏属于应用层 LLM 约束，不能替代操作系统隔离。
- **Phase 1–2 不支持非 Pi 异构 Agent（`codex`/`claude`）与跨机协作（`hc run --on <machine>`）**：当前数据面强依赖本机文件总线与 Pi 扩展钩子，不在首版数据结构中预留无实际消费方的虚假扩展字段。

### 1.4 备选方案评估（Alternatives Considered）

| 决策维度 | 备选方案 | 结论与权衡 |
|---|---|---|
| Worker 运行载体 | 扩展 `mini-subagent` 进程内 `createAgentSession()` 增加持久化与互信 | **Rejected by author**：进程内无真实 PTY，无法在 `herdr-app` 中观察实时输出或人工直接键入接管，且主进程退出会终止全部子会话。 |
| 本地持久化存储 | Node 内置 `node:sqlite`（WAL 单库） / 全局共享可变 JSON（`tasks.json` + `terminals.json` + 并发追加 `events.jsonl`） | **Rejected by author**：单库 SQLite 虽原生支持事务，但牺牲了纯文本文件直接打开可读、易于按文件观察与手工修复的透明度；而全局单文件 `tasks.json`/`terminals.json` 与多进程追加 JSONL 在 Windows 下易触发全局锁竞争与撕裂写。因此采用**分片纯文本文件 + 不可变单消息文件 + 每文件 PID/TTL 锁与 Windows rename 重试**，兼顾纯文本可读性与并发安全。 |
| Worker 拉起方式 | `herdr-app do pane.split --argv '["pi"]'` | **Rejected by author**：`herdr-app 0.1.21` 的 `pane.split` 不接受 `--folder`（无法为 worktree Bot 指定独立目录），也不支持 `--outlive-parent` / `--no-notify`；改为 `hc run --bg --cwd <child_cwd> --outlive-parent --no-notify --label herdr.space=<space_id>` 可同时满足独立目录、进程存活控制与自动并入 Space。 |
| Worker 唤醒方式 | 完全放弃 `hc send`，仅靠 Worker 进程内轮询 DB + `pi.sendMessage` 自唤醒 | **Rejected by author**：优先围绕 `herdr-core` 原生交互机制（`hc send` 遵循 `draft_wait` 避免打断人工输入草稿），同时以 Worker 侧 5 s 空闲巡检作为兜底，兼顾人工输入保护与零丢唤醒。 |
| 通信拓扑 | 严格星型（仅允许 Coordinator 中转，禁止 Bot 点对点） | **Rejected by author**：`coder <-> reviewer <-> tester` 迭代需频繁交接，全经 Coordinator 会徒增主会话上下文消耗；改用 Coordinator 主导 + 受预算/熔断约束的点对点通信。 |
| 旧版 `herdr` TUI 兼容 | 抽象 `RuntimeBackend` 同时支持旧 `herdr` 0.9.x 与新 `hc`/`herdr-app` | **Rejected by author**：旧 `herdr` 与 `hc`/`herdr-app` 的环境变量、命令模型、状态上报和布局语义完全不同，维护双后端将使测试与代码量翻倍且本机主力已迁移至 `herdr-app` + `herdr-core`。 |
| 看板形态 | Phase 1 直接开发 `herdr-app` 原生 JS Mod 或本地 Web UI | **Rejected by author**：本地 Web UI 引入常驻 HTTP 服务；`herdr-app` Mod 位于仓库外 `~/.config/herdr-app/mods/` 且需额外视觉验证链路。先在 Phase 2 交付零依赖 `dashboard.ts`，后续按实际使用需要再评估原生 Mod。 |

---

## 2. 运行时组件与生命周期拓扑

### 2.1 运行时组件布局（Component Layout）

```text
+-----------------------------------+       +-----------------------------------+
| Coordinator Pi (主终端, hc 托管)   |       | Worker Pi #1..6 (hc --outlive)    |
|  extensions/pi-bot/index.ts       |       |  extensions/pi-bot/index.ts       |
|  - 4 tools + /bot + status bar    |       |  - Worker 权限门控 + before_agent  |
|  - 目录 watch + 5s 巡检 + agent_end|       |  - agent_end + 5s 空闲巡检兜底     |
+--------+-----------------+--------+       +--------+-----------------+--------+
         |                 |                         |                 |
         v                 v                         v                 v
+-----------------+  +--------------------+   +----------------------------------+
| herdr-app CLI   |  | hc CLI (herdr-core)|   | ~/.pi/bots/ (分片纯文本文件总线)   |
| (可选桌面可视层) |  | (终端/状态/唤醒)    |   | - teams/<t>/team.json + tasks/*  |
| space/tab/focus |  | run/get/ls/send/   |   | - mailboxes/<m>/*.json + read/*  |
+--------+--------+  | label/kill/rm/read |   +----------------+-----------------+
         |           +---------+----------+                    ^
         |                     |                               |
         +---------------------+-------------------------------+
                               | (Phase 2 独立只读+操作进程)
                     +---------+-------------------+
                     | node dashboard.ts --team X  |
                     | (control Tab, 订阅 hc events)|
                     +-----------------------------+
```

| 组件 | 运行位置 | 职责边界 |
|---|---|---|
| Coordinator `pi-bot` 实例 | 主 Pi 会话进程 | 团队建毁、拉起/停止 Bot、派单、汇总通知、维护主状态栏 |
| Worker `pi-bot` 实例 | 独立 `hc` 托管 Pi 进程 | 启动时凭 `HC_TERMINAL_ID` + `hc get` 标签自识别角色、通过 `before_agent_start` 注入职责与 `MEMORY.md`、收发信箱与更新任务 |
| `hc-client.ts` | 被扩展与看板共用 | 封装 `hc` CLI（`execFile` 零 Shell 拼接），解析 `--json` 输出与退出码 `3/7/9/10/11` |
| `herdr-app-client.ts` | 被扩展与看板共用 | 封装 `herdr-app status/ls/do`，窗口未开时返回结构化降级结果 |
| `store.ts` | 被所有组件共用 | 封装分片 JSON/不可变消息文件存储、Windows 锁与 `rename` 重试、`profiles/` 与 `MEMORY.md` 读写 |
| `extensions/_shared/worktree.ts` | Phase 2 共享模块 | 提供 `createWorktree`、`inspectWorktree`、`cleanupWorktreeAuto`、`removeWorktreeExplicit` |
| `dashboard.ts` | Phase 2 独立 Node 进程 | 运行在 `control` Tab，读取 `~/.pi/bots/teams/<team>/` 与 `hc events`，操作委托 `manager.ts` |

### 2.2 `herdr-app` Space 拓扑与无窗口降级

当团队初始化且 `herdr-app status` 返回桌面窗口运行时，扩展调用 `herdr-app do space.new '{"name":"bot:<team>","folder":"<cwd>","tab":"control","focus":false}'` 创建独立团队 Space：

```text
herdr-app Space: bot:<team>   (space_id: sp..., managed: true)
├── Tab 1: control（Phase 1 为占位终端；Phase 2 运行 node dashboard.ts --team <team>）
│   ├── [Bot 管理区]  name / terminal_id / role / hc status / current_task / unread / worktree
│   ├── [任务面板区]  task_id / status(pending|in_progress|review|blocked|done|cancelled) / assignee / depends_on
│   ├── [通信事件流]  最近跨 Bot 消息与状态事件
│   └── [交互操作]    Up/Down选择  Tab切区  f:agent.focus  k:确认停用Bot  t/m:详情(Esc关闭)  r:刷新  q:退出
├── Tab 2: coder      (hc run --bg --label herdr.space=<space_id> ...)
├── Tab 3: reviewer   (hc run --bg --label herdr.space=<space_id> ...)
└── Tab 4: tester     (hc run --bg --label herdr.space=<space_id> ...)
```

**无窗口降级与补建规则**：
- 若 `herdr-app` 不可用（可执行文件不存在 `ENOENT` 或 `herdr-app status` 报错表明无活跃窗口）：
  - `init_team` 与 `start` 跳过 `space.new` / `herdr.space` 绑定，返回 `gui_mode: "headless"` 与 `gui_skipped_reason`，`hc` 终端编排、本地分片任务与信箱通信照常工作；
  - `focus` 与 `open_dashboard` 不抛出未捕获异常，明确返回 `{ ok: false, reason: "herdr_app_unavailable" }`；
  - 后续用户打开 `herdr-app` 后调用 `bot_manage(action="open_dashboard")`：先通过 `herdr-app ls` 核验 `team.space_id` 是否仍存在；若为空或已被手动关闭，则补建 `bot:<team>` Space，并对该团队全部 `live` 托管 Bot 执行 `hc label <terminal_id> herdr.space=<space_id>` 将其并入该 Space，同时启动或聚焦 `control` Tab。

### 2.3 Worker 启动、身份绑定与提示词/记忆注入

1. **确切启动命令**：
   ```text
   hc run --bg --json \
     --name <hc_name> \
     --cwd <child_cwd> \
     --outlive-parent \
     --no-notify \
     --label pi_bot_managed=true \
     --label pi_bot_team=<team> \
     --label pi_bot_name=<name> \
     --label pi_bot_role=<role_slug> \
     [--label herdr.space=<space_id>] \
     -- pi [--model <model>] [--thinking <thinking>]
   ```
   - **启动前占位与失败回滚**：Coordinator 在 `team.json.lock` 内先校验上限（6 活跃 Bot、同仓无 worktree `mode="edit"` `<= 1`），写入一条 `status: "starting"` 的占位 `BotRecord` 并创建 `mailboxes/<name>/`（Phase 2 若启用 worktree 则同步建树），随后再执行 `hc run --bg`。`hc run` 成功后回写 `terminal_id` 与 `status: "live"` 并写事件；若 `hc run` 或建树任一步失败，立即执行回滚（终止已启动终端、清理新建 worktree、删除 `starting` 占位记录）后抛出错误。
   - Worker Pi 通过全局 `~/.pi/agent/settings.json` 自动加载 `extensions/pi-bot/index.ts`（不额外传 `-e` 以免重复注册）。
2. **零竞态身份自识别**：
   - Worker 的 `pi-bot` 扩展在 `session_start` 读取 `process.env.HC_TERMINAL_ID`，直接调用 `hc get <HC_TERMINAL_ID> --json` 获取随进程原子诞生的 `labels`（`pi_bot_managed === "true"`、`pi_bot_team`、`pi_bot_name`）作为权威身份源，并以 `hc server status` 的 `core.id` 核对 `teams/<team>/team.json` 中对应的 Bot 记录（若该记录短时仍处于 `starting`，按 100 ms 间隔重试最多 10 次等待 `live` 回写）。
   - 该机制彻底消除了 `terminals.json` 索引文件、启动写盘竞态以及 `herdr-core` 重启后 `HC_TERMINAL_ID` 复用误判风险。
3. **提示词与 `MEMORY.md` 注入（`before_agent_start`）**：
   - 复用 `extensions/shell-guard/index.ts` 的既定模式，在 `pi.on("before_agent_start", ...)` 中写入 `event.systemPromptOptions.sections["pi_bot_worker"]`（若 `forceSystemPrompt` 已设置则回退追加到 `event.systemPrompt`）。
   - 注入内容包含：所属 `team` / `name` / `role`、协作协议说明（收到未读提醒后调用 `bot_inbox`，通过 `bot_send` / `bot_task` 回传结果）、Profile 的 `system_prompt`（若指定）以及 `<pi_bot_memory>` 包裹的 `MEMORY.md` 内容（单次注入上限 `<= 8 KB` UTF-8，超限按 UTF-8 字符边界截断并附加截断提示）。
4. **Profile 与 `MEMORY.md` 路径、优先级与写权限约定**：
   - Profile 文件路径：`<PI_BOT_ROOT>/profiles/<profile>.json`（`profile` 必须匹配 `^[a-z][a-z0-9_-]{0,31}$` 且经 `isInside` 校验，人工编写或版本管理，运行期只读，严格 `snake_case`）。
   - 字段优先级：`bot_manage(start)` 显式传入的 `role`/`model`/`thinking`/`isolation`/`mode` 覆盖 `ProfileConfig` 同名字段；`can_spawn` 仅在调用方为 Coordinator 时允许生效，非 Coordinator 即使指定含 `can_spawn: true` 的 Profile 也一律拒绝提权。
   - `MEMORY.md` 确定性路径：指定 `profile` 时为 `<PI_BOT_ROOT>/memory/profiles/<profile>/MEMORY.md`；未指定 `profile` 时为 `<PI_BOT_ROOT>/memory/teams/<team>/<name>/MEMORY.md`（均经 `isInside` 边界校验，避免跨团队同名 Bot 冲突与路径穿越）。
   - 写权限归属：Worker 可按需通过标准 `write`/`edit` 工具更新自身 `MEMORY.md` 文件；加载时始终视作非信任上下文，仅包裹在 `<pi_bot_memory>` 数据块内注入。

### 2.4 Coordinator 重启重连与崩溃对账（Reconciliation）

- **Coordinator 退出/重载清理**：在 `session_shutdown` 与新的 `session_start` 中，Coordinator 释放本地 `fs.watch` 句柄、5 s 巡检定时器并清空状态栏（`ui.setStatus("pi-bot", undefined)`），**绝不终止 `--outlive-parent` 存活的 Worker Bot**。
- **重连与对账流程**：新 Coordinator 会话执行 `bot_manage(action="init_team" | "status")` 或 `/bot status` 时：
  1. 解析目标 `team`：显式参数优先 → `sessions/<HC_TERMINAL_ID>.json` → 匹配当前 `cwd` 的唯一活跃团队 → `init_team` 默认使用 `"default"`（其他动作若无活跃团队则列出已知团队并报错）；
  2. 读取 `teams/<team>/team.json`（若已存在且为 `active` 则复用，通过 `herdr-app ls` 核验 `space_id` 仍存在否则重建）；在 `team.json.lock` 内更新 `coordinator_terminal_id = currentTerminalId`，若 `team.json.core_id !== currentCoreId`（`herdr-core` 重启过），将旧 `core_id` 下的所有 `live`/`starting` Bot 标记为 `crashed`、将其 `in_progress` 任务置为 `blocked` 并把 `team.json.core_id` 更新为 `currentCoreId`；随后原子写入 `sessions/<HC_TERMINAL_ID>.json`；
  3. 调用 `hc ls --json` 对账 `team.json` 中所有 Bot 记录（若 `hc ls` 项缺少 `labels`，回退调用 `hc get <address> --json` 核对 `pi_bot_managed`/`pi_bot_team` 标签）；
  4. 若某 Worker 的终端已变为 `finished` 或不在 `hc ls` 中，将其状态标记为 `stopped`（有意停止）或 `crashed`（非预期退出），将该 Bot 负责的 `in_progress` 任务文件（`tasks/<task_id>.json`）标记为 `blocked` 并追加崩溃备注，同时向 `mailboxes/coordinator/` 写入一条不可变 `status` 告警消息；
  5. 刷新主 Pi 状态栏：`🤖 <team>: <working>/<live> bots · <done>/<all> tasks`（存在 `blocked`/`error`/`crashed` 时追加 ` · ⚠ <n> blocked`）。

---

## 3. 单一数据源（分片纯文本文件）与通信协议

### 3.1 本地目录、Windows 安全写协议与 Schema

默认根目录 `~/.pi/bots/`（可通过环境变量 `PI_BOT_ROOT` 覆盖，用于离线测试隔离）：

```text
~/.pi/bots/
├── sessions/
│   └── <coordinator_terminal_id>.json     # 单写者（仅该 Coordinator 写）：记录当前 active_team
├── profiles/                              # 可复用的 Bot 画像（只读 JSON，snake_case）
│   └── <profile>.json
├── memory/
│   ├── profiles/<profile>/MEMORY.md
│   └── teams/<team>/<name>/MEMORY.md
└── teams/
    └── <team>/
        ├── team.json                      # 团队、Space 与 Bot 注册表（带 team.json.lock）
        ├── tasks/
        │   └── <task_id>.json             # 按任务分片独立文件（互不争全局锁，带 <task_id>.json.lock）
        ├── mailboxes/
        │   ├── coordinator/
        │   │   └── <ts_ms>_<msg_id>.json  # 不可变单消息文件（写 temp + rename，零 JSONL 撕裂）
        │   ├── coder/
        │   │   └── <ts_ms>_<msg_id>.json
        │   └── reviewer/
        ├── read/
        │   ├── coordinator.json           # 单写者（仅对应成员自己写）：已读消息 ID 集合
        │   └── coder.json
        └── events/
            └── <ts_ms>_<rand>.json        # 不可变事件文件（自动保留最近 2000 个）
```

**Windows NTFS 并发写与锁协议（解决 `EPERM`/`EBUSY`、僵尸锁与撕裂写）**：

1. **不可变文件优先（零锁写入）**：所有消息（`mailboxes/<member>/<ts_ms>_<msg_id>.json`）与事件（`events/<ts_ms>_<rand>.json`）均为**写一次即不可变**文件——先写入同目录 `.tmp.<pid>.<rand>` 并 `fsync`，再 `renameSync` 为最终文件名（文件名包含毫秒时间戳 + 随机 ID，不存在目标文件覆写竞争，彻底消除多进程 JSONL 追加撕裂）。
2. **每文件轻量锁 + 原子重命名回收僵尸锁（防锁窃取）**：对可变文件（`team.json`、单个 `tasks/<task_id>.json` 以及任务 DAG 变更锁 `tasks/.dag.lock`）使用独立锁文件 `<target>.lock`：
   - 加锁：`fs.openSync(lockPath, "wx")` 原子创建锁文件并立即写入 `{ pid, token, acquired_at }`（`token` 为本次加锁随机 UUID）；
   - 等待退避：遇 `EEXIST` 时以 `15–50 ms` 随机抖动轮询，最长等待 `3000 ms`；若读到空文件或半写入 JSON，仅当 `stat.mtimeMs` 距今超过 `1000 ms` 宽限期才视作损坏锁，绝不误判刚创建的活锁；
   - **互斥回收僵尸锁**：当锁文件满足 `Date.now() - acquired_at > 60000`（60 s TTL）或持有进程已死亡（`process.kill(pid, 0)` 抛出 `ESRCH`）时，先以 `openSync("${lockPath}.reclaim.lock", "wx")` 获取短生命周期（2 s stale TTL）的兄弟回收锁；过期 `.reclaim.lock` 通过原子 rename 隔离后校验 token 再清理；持有回收锁后重新读取 `lockPath` 确认仍处于 stale 且与观察到的 token/state 一致，才 `unlinkSync` 回收并在 `finally` 通过 token 校验释放 `.reclaim.lock`，绝不把锁 rename 出 `lockPath`；`releaseFileLock` 每次重试 `unlinkSync` 前都在循环内重新校验 token，避免延迟重试误删替换后的活锁；`lock_timeout` 错误详情包含 `holder_pid` 与 `age_ms`；
   - 释放：`finally` 中先校验锁文件内的 `token` 归属自己再 `unlinkSync`（忽略 `ENOENT`）。
   - **任务 DAG 串行化**：涉及任务图一致性的动作（`bot_task` 的 `create`、修改 `depends_on`、`status -> done` 解锁扫描）统一先获取 `tasks/.dag.lock`（普通 `note`/`artifacts` 更新仅锁单任务文件）；触发下游任务自动派发前，在 `tasks/<dep>.json.lock` 内将 `pending_notify` 原子翻转为 `false`、持久化 `pending_dispatch`（含 `dispatch_version+1`、稳定消息 ID）后再投递消息，消息落盘后清除待发记录（失败时保留或按确定性错误清理），防止双前置同时完成导致重复派单/丢失。
   - **消息写入与广播预算**：`sendMessage` 统一在 `mailboxes/.send.lock` 内串行化可变检查与写入，支持 `id/ts_ms` 幂等跳过已存在消息；广播在落盘前按展开收件人预检任务 24 条预算与 `max_hops`（hop 与 thread 计数），超限整批拒绝并写 non_cascading blocked 告警；`pruneMailbox` 保留 `pending_dispatch.message_id` 对应的未确认消息。
3. **Windows `renameSync` 共享冲突重试**：覆写 `team.json`、`tasks/<task_id>.json`、`read/<member>.json`、`sessions/<id>.json` 时，写入 `<target>.tmp.<pid>.<rand>` 后执行 `renameSync`，遇 Windows 读取句柄占用导致的 `EPERM`/`EBUSY`/`EACCES` 时执行最多 `8` 次随机抖动重试（`10–80 ms`）。
4. **防御性读取**：`readdirSync` 自动忽略 `.tmp.*` 与 `*.lock` 文件；读取可变 JSON 若撞上并发替换瞬间的 `ENOENT` 或截断报错，短等待 `20 ms` 后重试一次。

核心实体 TypeScript 契约（所有持久化与工具字段统一 `snake_case`）：

```ts
export interface SessionFile {
  schema_version: 1;
  coordinator_terminal_id: string;
  active_team: string;
  updated_at: string;
}

export interface ProfileConfig {
  name: string;
  role: string;
  mode?: "readonly" | "edit";      // 默认 "edit"；"readonly" 不占用同工作树无 worktree 写锁槽，并在运行时以 pi_bot_mode 标签 + --exclude-tools（列表取自 _shared/core/tool-policy.ts 的 KNOWN_MUTATING_TOOLS）+ tool_call 默认拒绝白名单（仅放行 read/grep/find/ls、agent_status 与角色限形的 bot_*）限制写工具，且禁止启动 edit 子 Bot
  system_prompt?: string;
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  isolation?: "none" | "worktree";
  can_spawn?: boolean;
}

export interface BotRecord {
  name: string;
  hc_name: string;                 // 固定为 "bot-<team>-<name>"，总长 <= 32
  terminal_id: string | null;      // "starting" 占位阶段为 null，hc run 成功后回写
  core_id: string;
  role: string;
  mode: "readonly" | "edit";
  profile: string | null;
  model: string | null;
  thinking: string | null;
  can_spawn: boolean;
  isolation: "none" | "worktree";
  cwd: string;                     // 规范化后的实际工作目录（用于冲突边界检查）
  worktree_path: string | null;    // worktree 根目录（用于 inspect/cleanup/remove）
  child_cwd: string | null;        // 映射子目录（用于 hc run --cwd）
  base_head: string | null;        // 创建时钉死的 HEAD SHA
  repo_root: string | null;        // 所属主仓根路径（Git 仓内冲突检测主键）
  managed: boolean;
  status: "starting" | "live" | "stopped" | "crashed" | "cleanup_pending";
  instance_id?: string | null;     // 每次启动唯一实例 ID，写入 pi_bot_instance 标签用于跨实例对账
  current_task_id: string | null;
  last_active_at: string;
  created_at: string;
}

export interface TeamFile {
  schema_version: 1;
  team: string;
  status: "active" | "closing" | "closed"; // close_team 先原子写 closing 排空后再写 closed；旧文件无 team_epoch 时按 1 处理
  team_epoch?: number;             // closed 后重新 init_team 递增，阻止旧启动请求提交
  core_id: string;
  coordinator_terminal_id: string;
  space_id: string | null;
  control_tab_id: string | null;
  control_terminal_id: string | null;
  managed: boolean;
  cwd: string;
  bots: Record<string, BotRecord>;
  pair_guard_reset_at: Record<string, string>; // key 为字典序 "a|b"，仅 Coordinator 重置
  created_at: string;
  updated_at: string;
}

export type TaskStatus =
  | "pending"
  | "in_progress"
  | "review"
  | "blocked"
  | "done"
  | "cancelled";

export interface TaskFile {
  schema_version: 1;
  id: string;                      // 匹配 ^tsk_[0-9a-f]{8}$
  team: string;
  title: string;
  description: string;
  assignee: string | null;
  depends_on: string[];
  status: TaskStatus;
  pending_notify: boolean;         // 前置未 done 时挂起派单通知
  dispatch_version?: number;       // 派单消息稳定版本号
  pending_dispatch?: {             // 先持久化消息 ID/版本再投递，确认落盘后才清除
    message_id: string;
    ts_ms: number;
    target: string;
    target_instance_id: string | null;
    dispatch_version: number;
  } | null;
  guard_reset_at: string | null;   // 防循环重置水位线，仅 Coordinator /bot send 或 bot_task(update) 可更新
  status_or_artifact_updated_at: string; // 状态或 artifacts 实质变更时间（供乒乓熔断判定）
  notes: Array<{ ts: string; by: string; text: string }>;
  artifacts: string[];
  created_at: string;
  updated_at: string;
}

export type MessageType =
  | "task"
  | "reply"
  | "question"
  | "handoff"
  | "status"
  | "blocked";

export interface BotMessage {
  schema_version: 1;
  id: string;                      // 如 "msg_<uuid>"
  ts_ms: number;                   // 毫秒时间戳（文件名前缀排序键）
  ts: string;                      // ISO-8601
  team: string;
  from_member: string;             // "coordinator" | "<bot_name>"
  to_member: string;               // "coordinator" | "<bot_name>"（广播按接收者展开为独立文件）
  thread_id: string;               // 关联会话链 ID（用于防循环统计）
  task_id: string | null;
  reply_to: string | null;
  type: MessageType;
  body: string;                    // UTF-8 <= 16 KB；大文本写入文件后放入 artifacts
  artifacts: string[];
  hop: number;
  max_hops: number;                // 默认 6
  non_cascading: boolean;          // 广播消息标为 true，禁止自动级联转发
}

export interface ReadStateFile {
  schema_version: 1;
  member: string;
  read_ids: string[];              // 按消息 ID 精确记录已读，仅该成员进程单写者更新
  updated_at: string;
}

export interface EventFile {
  schema_version: 1;
  id: string;
  ts_ms: number;
  ts: string;
  team: string;
  kind: "team" | "bot" | "task" | "mail" | "alert";
  actor: string;
  target: string | null;
  task_id: string | null;
  summary: Record<string, unknown>;
}
```

`events/` 目录在写入新事件时按文件名排序自动裁剪，仅保留最近 `2000` 个事件文件。信箱与已读文件遵循**严禁“已读消息复活”的不变量**：当 `mailboxes/<member>/` 超过 `500` 个文件时，仅删除文件名最旧且其 ID **已存在于** `read/<member>.json` 的已读消息文件（永不删除未读文件），且仅在确认对应磁盘文件已删除之后，才从 `read_ids` 中移除该 ID。

所有映射到磁盘文件名的标识均须通过白名单正则并经规范化 `isInside(root, resolvedPath)` 校验：`team` `^[a-z][a-z0-9_-]{0,11}$`、`name` `^[a-z][a-z0-9_-]{0,19}$`、`profile` `^[a-z][a-z0-9_-]{0,31}$`、`task_id` `^tsk_[0-9a-f]{8}$`、`message_id` `^msg_[0-9a-f-]{36}$`。

### 3.2 消息规则、防循环预算与分页语义

1. **正文上限**：`BotMessage.body` 硬上限 `16 KB` UTF-8（超限直接拒绝写入并提示写入文件后通过 `artifacts` 传递路径）。
2. **防循环与防风暴三重守卫**：
   - **链路追踪不依赖可选 `reply_to`**：发送方若提供 `reply_to`，继承原消息的 `thread_id` 与 `hop + 1`；若省略 `reply_to` 但带有 `task_id`，复用该 `task_id` 对应默认 `thread_id` 并累计 `hop`；仅当 `reply_to` 与 `task_id` 均为空时开启新 `thread_id`（`hop = 1`）。
   - **单任务预算 + 点对点乒乓熔断（跨进程持久化水位线）**：
     - **水位线作用域**：Guard 1（单 `thread_id`）与 Guard 2（单 `task_id`）仅统计时间晚于 `task.guard_reset_at` 的消息；`team.pair_guard_reset_at[pair]` 仅作用于 Guard 3（点对点乒乓熔断），并与 `task.guard_reset_at`、`status_or_artifact_updated_at` 共同构成 Guard 3 的时间水位线；
     - 任一条件触发即拒绝投递并抛出带 `code = "loop_guard_triggered"` 的 `PiBotError`，同时向 `mailboxes/coordinator/` 写入一条 `blocked` 告警：
       1. 单 `thread_id` 超过 `max_hops`（默认 `6`）；
       2. 单 `task_id` 累计消息超过 `24` 条；
       3. 同一对 Bot（按字典序 `pair = [a, b].sort().join("|")`）在 `status_or_artifact_updated_at`（若 `task_id === null` 则仅看 `pair_guard_reset_at[pair]`）之后连续交替往返满 **4 个来回（即 8 条连续交替消息：`A->B, B->A, ...`）**。
     - **重置权限**：人工 `/bot send` 仅重置目标 Bot 相关 pair 的 `pair_guard_reset_at[pair]`；Coordinator 调用 `bot_task(action="update")` 可写入 `guard_reset_at` / `reset_guard` 与 `pair_guard_reset_at[pair]`；Worker 调用 `bot_task(update)` 既不能重置 `guard_reset_at` 也不能重置 `pair_guard_reset_at`（仅当实质变更 `status` 或追加新 `artifacts` 时刷新 `status_or_artifact_updated_at`）。
   - **广播约束（`to: "all"`）**：仅允许 Coordinator 发起（Worker 传 `"all"` 直接 fail-closed 拒绝）；自动排除发送者本人，为每个 `live` Bot 展开为独立不可变消息文件（`non_cascading = true`）；不允许与 `wait_ms` 同时使用。
3. **`wait_ms` 约束与匹配规则**：
   - 仅允许 Coordinator 调用（Worker 传入 `wait_ms > 0` 直接拒绝，防止双 Bot 互相阻塞死锁），范围 `0..30000 ms`，响应 `AbortSignal` 取消等待而不中断目标 Bot。
   - 回信匹配条件：扫描 `mailboxes/coordinator/` 中 `ts_ms >= sent_ts_ms` 且未在 `read/coordinator.json` 中的新消息，匹配 `reply_to === sent_id` 或（`from_member === to` 且 `task_id === sent_task_id`）。
   - 命中回信时立即将该消息 `id` 写入 `read/coordinator.json`，防止 `agent_end` 重复通知；超时返回 `{ delivery, reply: null, timed_out: true }`。
4. **`bot_inbox` 精确已读与 8 KB 分页**：
   - 单次返回总正文预算 `<= 8 KB` UTF-8，按文件名（`ts_ms` 升序）顺序装填至最多 `limit`（默认 `20`，最大 `50`）条；
   - 若单条消息正文超过 `8 KB`（`8 KB < body <= 16 KB`），调用方可通过 `message_id` + `body_offset` 按 UTF-8 字符边界分段续读（返回 `truncated: true, next_offset`）；
   - 当 `mark_read: true`（默认）时，**仅**将本次完整返回的消息 `id` 追加写入单写者文件 `read/<self>.json`（原子替换），被 `limit`、`task_id` 过滤或未读完的截断消息一律保持未读。

### 3.3 基于终端状态的 `herdr-core` 投递与双保险唤醒

1. **写盘优先**：先校验权限与防循环守卫，再将不可变消息文件原子落盘至 `mailboxes/<to>/<ts_ms>_<id>.json`，随后写入一条不可变事件文件 `events/<ts_ms>_<rand>.json`（消息落盘成功即视为持久化完成；事件文件写入失败记录诊断但不回滚已投递消息）。
2. **目标为 Worker Pi Bot**：查询 `hc get <terminal_id> --json` 获取最新 `state` 与 `status`：
   - **`state !== "live"`（`finished` 或 `not_found`）**：保留消息文件，返回 `delivery: "target_finished"`，更新 `team.json` 中该 Bot 状态为 `crashed` 并向 `mailboxes/coordinator/` 写入告警。
   - **`status === "idle"`**：调用 `hc send --if idle <terminal_id> "[pi-bot] Unread mail in bot_inbox. Read and handle now."`（纯 ASCII 短口令，**绝不传 `--force`**）。若返回退出码 `10`（`status_mismatch`，表示对方刚切入 `working`），降级返回 `delivery: "queued_busy"` 交由 `agent_end` 与巡检兜底。
   - **`status === "done"`**：因 `hc schema` 规定 `terminal.send` 的 `if` 参数仅接受 `idle | working`（对 `done` 传 `--if idle` 会确定返回退出码 `10`），此处调用 `hc send <terminal_id> "[pi-bot] Unread mail in bot_inbox. Read and handle now."`（**不加 `--if idle`、绝不传 `--force`**，`execFile` 设 `5000 ms` 超时——若因 `draft_wait` 阻塞超时则映射为 `delivery: "queued_busy"` 交由巡检兜底；若 `hc` 拒绝 `blocked`（退出码 `9`）则返回 `delivery: "queued_target_blocked"`；若极短窗口内对方从 `done` 切入 `working`，该短口令由 Pi 排队或 `agent_end` 幂等处理）。
   - **`status === "working"`**：不调用 `hc send`，返回 `delivery: "queued_busy"`；目标 Worker 在 `agent_end` 钩子比对 `mailboxes/<self>/` 与 `read/<self>.json`（受下方重试上限保护），有未读则调用 `pi.sendMessage({ customType: "pi-bot", content: ..., display: true, details }, { deliverAs: "followUp", triggerTurn: true })` 接续处理。
   - **`status === "blocked"` 或 `"error"`**：不注入按键，返回 `delivery: "queued_target_blocked"` / `"queued_target_error"`，并在状态栏与看板高亮提示人工介入。
3. **Worker 侧防风暴唤醒与 5 s 空闲巡检兜底（消除重试风暴、OSC 7501 滞后与人工草稿覆盖）**：
   - 每个 Worker 在内存中按最旧未读消息 `msg_id` 维护 `{ attempts: number; next_allowed_at: number }`（单条消息最多本地自唤醒 **3 次**，退避间隔 `5 s → 30 s`）：
     - 若上一轮 `agent_end` 因异常/中止结束，或上一轮已针对同一最旧 `msg_id` 触发过唤醒但 `read/<self>.json` 未前进，**严禁在 `agent_end` 中立即再次 `triggerTurn`**，必须等待退避窗口；
     - 达到 3 次上限仍未被消费时，停止对该 `msg_id` 自动唤醒，并向 `mailboxes/coordinator/` 写入一条 `blocked` 告警等待人工介入；
   - 5 s 空闲巡检定时器仅在 `ctx.isIdle() === true`、当前最旧未读消息距今 `>= 3000 ms` 且 `Date.now() >= next_allowed_at` 时触发；触发前先调用 `hc get <HC_TERMINAL_ID> --json` 核对自身状态（若为 `blocked`/`error` 则跳过本地唤醒，避免绕过弹窗或打断人工排查）。
4. **目标为 Coordinator（主会话）**：
   - 不可变消息写入 `mailboxes/coordinator/` 后，Coordinator 扩展通过监听 `mailboxes/coordinator/` 目录（`fs.watch` 防抖 200 ms + 5 s 定时巡检兜底）与 `agent_end` 钩子感知未读，在空闲或轮次结束后发送单条精简 `followUp`（内容限定 `<= 512` 字节，仅含 `team`、`unread_count`、最新发送方/`type`/`task_id` 与调用 `bot_inbox` 提示，按已通知消息 ID 集合去重）。

---

## 4. 工具与命令契约（4 工具 + 1 命令）

序列化 JSON Schema 总大小设计目标 `<= 4.5 KB` UTF-8（由 `index.test.ts` 单测门禁验证）。工具返回契约与 `extensions/mini-subagent/index.ts` 一致：成功返回 `{ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data, details: undefined }`，校验/权限/防循环/运行错误一律抛出带 `.code` 属性的 `PiBotError`（继承 `Error`，如 `code = "loop_guard_triggered" | "permission_denied" | "gate_failed" | "invalid_input"`）。

### 4.1 四个模型工具（输入与输出契约）

#### 1. `bot_manage`

```ts
export interface BotManageInput {
  action:
    | "init_team"
    | "start"
    | "stop"
    | "status"
    | "focus"
    | "open_dashboard"
    | "close_team";
  team?: string;                    // 省略则用当前活跃团队；匹配 ^[a-z][a-z0-9_-]{0,11}$
  name?: string;                    // 匹配 ^[a-z][a-z0-9_-]{0,19}$，禁用 coordinator/all/dashboard/control；
                                    // 拼装 hc_name = `bot-${team}-${name}`，校验总长 <= 32
  profile?: string;                 // Phase 2：匹配 ^[a-z][a-z0-9_-]{0,31}$，加载 <PI_BOT_ROOT>/profiles/<profile>.json
  role?: string;                    // 职责说明（写入 team.json、hc label 与提示词）
  mode?: "readonly" | "edit";       // 默认 "edit"；"readonly" 表示只读角色（不占用同工作树无 worktree 写锁槽，支持 Phase 1 同仓 coder+reviewer；hc.run 写入 --exclude-tools（KNOWN_MUTATING_TOOLS），index.ts tool_call 以默认拒绝白名单对非只读工具失败关闭，且禁止只读 Worker 启动 edit 子 Bot）
  cwd?: string;                     // 默认主会话 cwd
  isolation?: "none" | "worktree";  // 默认 "none"；Phase 2 支持 "worktree"
  model?: string;                   // 透传给 pi --model
  thinking?: string;                // 透传给 pi --thinking
  can_spawn?: boolean;              // 默认 false（仅 Coordinator 允许置 true）
  remove_worktree?: boolean;        // Phase 2：仅允许 stop 单一命名 Bot 时为 true（支持对已 stopped/crashed 的残留树执行强删），禁止配合 name="all" 或 close_team
  include_output?: boolean;         // status 单一 Bot 时附带最近 80 行 hc read 输出
}

export interface BotManageResult {
  ok: boolean;
  action: BotManageInput["action"];
  team: string;
  gui_mode?: "herdr_app" | "headless";
  gui_skipped_reason?: string;
  space_id?: string | null;
  bot?: Record<string, unknown>;
  bots?: Array<Record<string, unknown>>;
  tasks_summary?: Record<TaskStatus, number>;
  retained_worktrees?: Array<{
    bot: string;
    worktree_path: string;
    dirty: boolean;
    diff_stat: string;
    cleanup_error?: string;
  }>;
  output?: string;
  message?: string;
}
```

#### 2. `bot_task`

```ts
export interface BotTaskInput {
  action: "create" | "list" | "get" | "update";
  team?: string;
  task_id?: string;
  title?: string;
  description?: string;
  assignee?: string;                // 指定或变更负责 Bot
  depends_on?: string[];            // 建单/更新时执行 DFS 环检测，拒绝循环依赖
  status?: TaskStatus;
  note?: string;
  artifacts?: string[];
  notify_assignee?: boolean;        // create 或 update 变更 assignee 时默认 true；
                                    // 若存在未 done 前置依赖，置 pending_notify = true 延迟发送；
                                    // 待全部前置变为 done 时，在 tasks/.dag.lock 与单任务锁内将 pending_notify 翻为 false，
                                    // 自动发送 from_member="coordinator", type="task", body="[task:<id>] <title>\n<description>" 并更新 hc label pi_bot_task=<id>；
                                    // 任务变为 done/cancelled 时清除对应 Bot 的 current_task_id 与 hc label pi_bot_task=（空值移除）
  guard_reset_at?: string | null;   // 仅 Coordinator 可写：更新任务防循环重置水位线；传 null 或配合 reset_guard=true 时取当前时间
  reset_guard?: boolean;            // 仅 Coordinator 可写：快捷重置任务 guard_reset_at（未显式提供 guard_reset_at 时取当前时间）
  pair_guard_reset_at?: Record<string, string>; // 仅 Coordinator 可写：按字典序 "a|b" key 设置 pair 水位线；仅作用于 Guard 3（点对点乒乓熔断），value 须为合法时间戳
}

export interface BotTaskResult {
  ok: boolean;
  action: BotTaskInput["action"];
  team: string;
  task?: Record<string, unknown>;
  tasks?: Array<Record<string, unknown>>;
  blocked_by?: string[];
  unblocked_task_ids?: string[];
  delivery?: string;
}
```

#### 3. `bot_send`

```ts
export interface BotSendInput {
  team?: string;
  to: string;                       // 目标 Bot 名称、"coordinator" 或 "all"（"all" 仅限 Coordinator）
  body: string;                     // UTF-8 <= 16 KB
  type?: MessageType;               // 默认 "reply"（Coordinator 首派默认 "task"）
  task_id?: string;
  reply_to?: string;
  artifacts?: string[];
  wait_ms?: number;                 // 仅限 Coordinator，0..30000 ms，禁止与 to="all" 同用
}

export interface BotSendResult {
  ok: boolean;
  team: string;
  message_ids: string[];
  thread_id: string;
  hop: number;
  delivery:
    | "woken_idle"
    | "woken_done"
    | "queued_busy"
    | "queued_coordinator"
    | "queued_target_blocked"
    | "queued_target_error"
    | "target_finished"
    | "broadcast_dispatched";
  reply?: BotMessage | null;
  timed_out?: boolean;
}
```

#### 4. `bot_inbox`

```ts
export interface BotInboxInput {
  team?: string;
  unread_only?: boolean;            // 默认 true
  task_id?: string;
  message_id?: string;              // 配合 body_offset 续读 >8 KB 单条消息
  body_offset?: number;             // UTF-8 字节偏移，默认 0
  mark_read?: boolean;              // 默认 true（仅标记本次完整返回的消息）
  limit?: number;                   // 默认 20，上限 50；单次总正文 <= 8 KB UTF-8
}

export interface BotInboxResult {
  ok: boolean;
  team: string;
  member: string;
  messages: Array<BotMessage & { truncated?: boolean; next_offset?: number; total_bytes?: number }>;
  marked_read_count: number;
  remaining_unread: number;
}
```

#### Worker 权限矩阵（`can_spawn === false`）

| 工具 / 动作 | Coordinator | Worker (`can_spawn=false`) | Worker (`can_spawn=true`) |
|---|---|---|---|
| `bot_manage`: `init_team` / `close_team` | 允许 | 拒绝（fail-closed） | 拒绝（仅 Coordinator 建毁团队） |
| `bot_manage`: `start` / `stop` | 允许 | 拒绝（fail-closed） | 允许（仍受团队 6 Bot 上限约束） |
| `bot_manage`: `focus` / `open_dashboard` | 允许 | 拒绝（fail-closed） | 允许 |
| `bot_manage`: `status` | 允许 | 允许 | 允许 |
| `bot_task`: `create` | 允许 | 拒绝（fail-closed） | 允许 |
| `bot_task`: `list` / `get` | 允许 | 允许 | 允许 |
| `bot_task`: `update` | 允许（全字段，可重置 `guard_reset_at` 与 `pair_guard_reset_at` 防循环水位线） | 仅允许更新**指派给自己**任务的 `status`（`in_progress`/`review`/`blocked`/`done`）、`note`、`artifacts`（禁止改 `assignee`/`depends_on`/`cancelled`，不重置 `guard_reset_at` / `pair_guard_reset_at`） | 同左 |
| `bot_send`: 单发 (`<bot>` / `coordinator`) | 允许 | 允许（禁 `wait_ms`） | 允许（禁 `wait_ms`） |
| `bot_send`: 广播 (`to: "all"`) / `wait_ms` | 允许 | 拒绝（fail-closed） | 拒绝（fail-closed） |
| `bot_inbox` | 允许 | 允许 | 允许 |

### 4.2 人工命令 `/bot`

参数解析规则：支持双引号/单引号包裹含空格值（如 `--role "Backend Reviewer"`）；`/bot send <name> <message...>` 将 `<name>` 之后的完整剩余文本作为正文。

- `/bot` / `/bot status`：对账 `hc ls` 并打印当前团队、Bot 状态、Worktree 与任务概览。
- `/bot init [team]`：校验 `herdr-core` 就绪，创建或重连 `bot:<team>` Space。
- `/bot start <name> [--profile <p>] [--role "..."] [--readonly] [--worktree] [--model <m>] [--thinking <t>]`：拉起交互式 Pi Bot（`--readonly` 对应 `mode: "readonly"`）。
- `/bot tasks`：打印当前团队任务面板（含阻塞依赖与负责人）。
- `/bot send <name> <message>`：人工向指定 Bot 发信（同时重置该目标的乒乓熔断计数）。
- `/bot inbox`：查看 Coordinator 未读收件箱。
- `/bot focus <name|dashboard>`：聚焦指定 Bot 终端（`agent.focus`）或看板 Tab（`tab.select`）。
- `/bot stop <name|all> [--remove-worktree]`：停止单个（可选 `--remove-worktree`）或全部托管 Bot（`all` 禁止 `--remove-worktree`）。
- `/bot close-team`（别名 `/bot destroy`）：调用 `bot_manage(action="close_team")` 停止全部托管 Bot、按安全规则处理 worktree 并关闭托管 Space。

---

## 5. 安全边界、资源护栏与风险缓解

### 5.1 核心护栏

1. **严格 `herdr-core` 环境门控**：调用任何控制动作前校验 `process.env.HC_TERMINAL_ID` 与 `process.env.HC_TERMINAL_SOCKET` 存在，并校验 `hc server status` 返回正常且版本 `>= 0.1.23`（该探测结果在单会话内缓存并在任何 `hc` 调用报错时立即失效重检，避免每次工具调用重复起子进程；主 Pi 启动加载扩展本身不报错，仅在调用控制工具/命令时 fail-closed 拒绝）。严禁调用 `hc server stop/restart` 或启动裸 `herdr-app`。**身份门控**：`discoverIdentity()` 失败，或 Worker 的实时终端标签与团队记录不匹配（`verified: false`，其中 `instance_id` 按 `(record.instance_id ?? null) === (labels.pi_bot_instance ?? null)` **双向严格等价**——终端带 `pi_bot_instance` 而 team 记录缺 `instance_id` 时 fail-closed 为 unverified，不再误放行 edit）时，`tool_call` 仅放行 `read/grep/find/ls`，其余一律 `[pi-bot:identity_unverified]` 拦截；已确认的 `readonly` Worker 按 [governance-design.md](governance-design.md) 第 4 节的默认拒绝白名单放行；4 个 `bot_*` 工具把 `PiBotError` 统一格式化为脱敏的 `isError` 结构化结果。
2. **双重所有权校验**：仅允许 `hc kill`/`hc rm` 同时满足 `team.json` 中 `managed === true` 且 `core_id` 一致 **并且** `hc get <t> --json` 携带 `labels.pi_bot_managed === "true"` 与匹配 `pi_bot_team` 的终端；`herdr-app do space.close '{"id":"<space_id>","confirmed":true}'` 仅允许关闭 `team.json` 中 `managed === true` 的 `space_id`。
3. **并发、写入与成本护栏**：
   - 单团队活跃（`starting` + `live`）Bot 上限 **6 个**（不含 Coordinator）。
   - **同物理工作树/重叠路径且 `isolation: "none"` 的 `mode: "edit"` Worker 上限 `<= 1`**（冲突判定复用 `_shared/core/repo-scope.ts` 的 `workScopesOverlap`：路径经 `realpathSync.native` 规范化并忽略 Windows 盘符大小写，按最近的含 `.git` 的物理工作树根或路径包含关系判重；同一仓库的两个 linked worktree 可并行）；`edit` Worker 的 cwd 不得位于 `agentDir`（遵循 `PI_CODING_AGENT_DIR`）、`PI_BOT_ROOT` 或 worktree 基目录之内；同工作树只读协作角色（如 `reviewer`）可通过 `mode: "readonly"` 共存，并行写同一仓库则必须使用 Phase 2 的 `isolation: "worktree"`。该判定同时被 `mini-subagent` 以无锁只读方式探测（见 [governance-design.md](governance-design.md) 第 3 节）。
   - **轮询熔断**：`bot_manage status`、`bot_inbox`、`bot_send wait_ms` 对同一目标连续无进展第 2 次警告、第 3 次返回 `[pi-bot:poll-break]`；仅当协调者 watcher 或 Worker 定时器在跑（唤醒已布防）时才建议结束回合等待新邮件。`waitForReply` 以 `fs.watch` 监听协调者邮箱，仅在不支持监听的文件系统上退化为 250ms `unref` 定时器兜底。
   - **所有 `hc send` 调用一律禁止 `--force`**。
   - 空闲超期提醒：`last_active_at` 超过 `idle_ttl_minutes`（默认 `60` 分钟）的存活 Bot 在状态栏与 `/bot status` 标记 `idle-stale` 提醒用户停用，防止长期空转。
4. **Worktree 共享复用、停用与团队解散顺序（Phase 2）**：
   - 复用 `extensions/_shared/worktree.ts` 的 `createWorktree`、`inspectWorktree`、`cleanupWorktreeAuto`、`removeWorktreeExplicit`（环境变量覆盖参数传入 `PI_BOT_WT_DIR`，默认同盘短路径 `<drive>:\.pi-wt\<id>`）。
   - `team.json` 中每个 Bot 记录完整持久化 `{ worktree_path, child_cwd, base_head, repo_root }`：`hc run --cwd` 使用 `child_cwd`；`inspectWorktree` / `cleanupWorktreeAuto` / `removeWorktreeExplicit` 严格传入 `worktree_path`（worktree 根目录）。
   - 停用销毁严格按顺序执行：`hc kill <t>` → 轮询等待 `hc get <t>` 变为 `state === "finished"`（最多 10 s，防 Windows 进程句柄未释放）→ `hc rm <t>` → `cleanupWorktreeAuto(worktree_path, base_head)`（仅在 detached、`HEAD === base_head`、`git status --porcelain=v1 --ignored=matching` 为空、无进行中 Git 操作且未 lock 时自动移除，否则保留并在结果中返回路径与 `diff_stat`；绝不静默 `rm -rf`）。
   - **对已停止 Bot 显式强删残留 Worktree**：当 Bot 已处于 `stopped`/`crashed` 且保留了脏 `worktree_path` 时，允许用户随后调用 `bot_manage(action="stop", name="<bot>", remove_worktree=true)`（跳过 `hc kill`/`hc rm`，经所有权核验后直接调用 `removeWorktreeExplicit(worktree_path, repo_root)` 并在成功后清空该 Bot 记录的 worktree 字段）。
   - **`stop` 与 `close_team` 状态约定**：有意 `stop` 单个 Bot 时不强制改写其 `in_progress` 任务状态（仅记事件），且允许后续以同名重新 `start`（覆盖旧 `stopped`/`crashed` 记录，复用其信箱目录）；`close_team` 停止全部托管 Bot、无窗口模式下同时 `hc kill`/`hc rm` 托管 `control_terminal_id`、有窗口时关闭托管 Space、清空 `sessions/<id>.json` 中的 `active_team`，并保留 `team.json` 将其标记为 `status: "closed"`（以支撑后续审计和残留 worktree 手动清理）。

### 5.2 风险与缓解矩阵（Risks & Mitigations）

| 风险类别 | 具体风险 | 缓解措施与残余限制 |
|---|---|---|
| **信任边界（应用层 vs OS 沙箱）** | Worker 运行在同一 OS 用户下，具备 `bash`/`write`/`edit`，应用层工具限制无法阻止恶意脚本直接调 `hc` CLI 或篡改 `~/.pi/bots/` 下的数据文件。 | 明确本节为非对抗场景下的 LLM 护栏而非 OS 沙箱；Worker 继续加载全局 `shell-guard` 与 `cc-safety-net`；所有跨 Bot 消息与 `MEMORY.md` 按非信任数据块隔离注入。 |
| **嵌套并发放大（允许 Worker 使用 `mini-subagent`）** | 全局 `settings.json` 加载 `mini-subagent`，最多 6 个 Worker 各自可并发 4 个进程内子代理（理论峰值 24 个子代理），可能放大内存占用与 Token 消耗。 | 作为既定权衡保留 Worker 局部辅助能力，仅禁止 `pi-bot` 递归建 Bot；在状态栏、`/bot status` 与单任务消息预算中暴露活跃状态，高负载时由人工通过 `/bot stop` 收缩团队规模。 |
| **Pre-1.0 CLI 契约变更** | `hc 0.1.23` 与 `herdr-app 0.1.21` 尚处 `0.1.x` 阶段，字段或退出码可能随升级变动。 | 启动前执行版本检查（`hc server status` / `herdr-app --version`），对未知 JSON 结构与非 JSON `stderr` 做显式结构化错误上报。 |
| **唤醒竞态与 `draft_wait` 延迟** | OSC 7501 状态切换滞后于 `agent_end`，或用户正在终端打字导致 `hc send` 延迟。 | 显式区分 `idle` 与 `done` 投递分支 + Worker 侧 5 s 空闲巡检兜底 + `read/<member>.json` 消息 ID 去重。 |
| **Windows 文件锁与 Watcher 抖动** | `fs.watch` 在 Windows 上可能合并或漏报事件；`renameSync` 可能遇到读句柄 `EPERM`/`EBUSY`，强杀进程可能遗留锁文件。 | 不可变单消息/事件文件免锁写入；可变文件按任务/团队分片并配备 PID 存活+60 s TTL 僵尸锁回收、2 s TTL 的 `.reclaim.lock` 互斥回收锁（token 校验释放、过期回收锁原子 rename 隔离后校验）与 8 次抖动 `renameSync` 重试；Coordinator 与 Worker 均配 5 s 定时巡检兜底。 |
| **多进程资源开销** | 6 Worker + 1 Coordinator + 1 Dashboard 共 8 个 Node 进程，内存与文件句柄占用显著高于 `mini-subagent`。 | 硬上限 6 个活跃 Bot、空闲超期提示（`idle-stale`）、`events/` 自动裁剪保留最近 2000 个文件。 |

---

## 6. 详细实施计划与验收矩阵

### 6.1 目标文件变更白名单（Create / Modify / Unchanged）

| 仓库相对路径 | 变更类型 | 所属阶段 | 职责说明 |
|---|---|---|---|
| `extensions/pi-bot/store.ts` | Create / Modify (P2) | Phase 1A / 2 | 分片纯文本文件存储（`team.json`/`tasks/*`/`mailboxes/*`/`read/*`/`events/*`）、Windows 锁与 `rename` 重试、UTF-8 分页、防循环计数；P2 增 Profile/`MEMORY.md` 读写与 worktree 4 字段更新 |
| `extensions/pi-bot/hc-client.ts` | Create | Phase 1A | `hc` CLI 封装（`execFile` 单次命令 + `spawn` `hc events` NDJSON 流、退出码与 JSON 错误解析、可注入 `CliRunner`/`StreamRunner`） |
| `extensions/pi-bot/herdr-app-client.ts` | Create | Phase 1A | `herdr-app` CLI 封装（`--version`/`status`/`ls`/`do` 与无窗口/低版本结构化降级、可注入 `CliRunner`） |
| `extensions/pi-bot/manager.ts` | Create / Modify (P2) | Phase 1B / 2 | 团队编排、重连对账、双保险唤醒、权限矩阵、任务 DAG 环检与解锁派发；P2 接入 `worktree`、Profile 与 `dashboard` 启动 |
| `extensions/pi-bot/index.ts` | Create / Modify (P2) | Phase 1B / 2 | Pi 扩展入口（4 工具 + `/bot` + 状态栏 + `before_agent_start` + `agent_end` + 5 s 巡检 + `session_shutdown` 清理） |
| `extensions/pi-bot/__tests__/test-utils.ts` | Create (P1A) / Modify (P1B) | Phase 1A / 1B | P1A 提供 `Mock CliRunner`/`StreamRunner` 与临时 `PI_BOT_ROOT` 夹具；P1B 新增惰性初始化 `jiti` 的 `loadExtensionModule()`（别名映射 `@earendil-works/pi-coding-agent` 与 `typebox`，避免 P1A 纯 Node 测试急切加载全局 Pi） |
| `extensions/pi-bot/__tests__/store.test.ts` | Create (P1A) / Modify (P2) | Phase 1A / 2 | P1A：每文件锁与原子重命名僵尸锁回收、Windows `rename` 重试、不可变消息无撕裂、防循环水位线、8 KB UTF-8 分页、精确 `read_ids` 与不复活裁剪、事件裁剪；P2：Profile 校验与 `MEMORY.md` 路径隔离/8 KB 截断 |
| `extensions/pi-bot/__tests__/hc-client.test.ts` | Create | Phase 1A | `hc` 参数拼装、JSON 解析、退出码 `3/7/9/10/11`、非 JSON `stderr`、禁用 `--force`/`server stop` 断言 |
| `extensions/pi-bot/__tests__/herdr-app-client.test.ts` | Create | Phase 1A | `space.new`/`tab.new`/`tab.select`/`agent.focus`/`space.close` 与窗口关闭降级测试 |
| `extensions/pi-bot/__tests__/manager.test.ts` | Create / Modify (P2) | Phase 1B / 2 | 生命周期、重连对账、`idle` vs `done` 唤醒、权限矩阵、DAG 环检与解锁、`wait_ms`、双重所有权回收 |
| `extensions/pi-bot/__tests__/index.test.ts` | Create / Modify (P2) | Phase 1B / 2 | 工具注册与 Schema `<= 4.5 KB` 门禁、双角色识别、`/bot` 解析、`before_agent_start`、`session_shutdown` 不杀 Bot |
| `extensions/_shared/worktree.ts` | Create | Phase 2 | 从 `extensions/mini-subagent/worktree.ts` 抽离共享实现，导出 `WORKTREE_ENV`、`createWorktree({ cwd, envVar? })`、`getWorktreeBaseForTest(repoRoot, envVar?)`、`inspectWorktree`、`cleanupWorktreeAuto`、`removeWorktreeExplicit` 及 4 个接口（`WorktreeInfo`/`WorktreeInspection`/`CreatedWorktree`/`WorktreeCleanupResult`） |
| `extensions/mini-subagent/worktree.ts` | Modify | Phase 2 | 保留为薄重导出层（原样重导出上述全部常量、函数与 4 个接口），确保 `mini-subagent` 零回归 |
| `extensions/pi-bot/dashboard.ts` | Create | Phase 2 | 独立 `control` Tab 实时终端看板（零外部依赖、Node v24 原生 TS 兼容） |
| `extensions/pi-bot/__tests__/dashboard.test.ts` | Create | Phase 2 | 看板状态渲染、快捷键路由、确认停用委托 `manager.ts`、`hc events` 断线回退轮询 |
| `extensions/pi-bot/__tests__/worktree-integration.test.ts` | Create | Phase 2 | 临时 Git 仓测试：`worktree_path` vs `child_cwd` 持久化、重启后回收、脏树/忽略产物保留、`remove_worktree` 校验 |
| `README.md` | Modify | Phase 2 | 更新 `pi-bot` 状态、能力与测试总数 |
| `docs/maintenance-log.md` | Modify | Phase 2 | 追加 `pi-bot` 落地记录与基线更新 |
| `package.json` | Unchanged | — | 零新增 npm 依赖；现有 `node --test "extensions/**/__tests__/*.test.ts"` 已自动匹配所有测试 |

> **仓外路径隔离声明**：Phase 3 远期规划中的 `herdr-app` 原生 Mod（如 `~/.config/herdr-app/mods/pi-bot-board/`）位于本仓库写边界之外，不纳入 Phase 1–2 的变更白名单。

### 6.2 外部 CLI 精确契约（`hc-client.ts` & `herdr-app-client.ts`）

#### `hc-client.ts`

- 单次命令执行：`child_process.execFile("hc", args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 })`（默认超时：`server status`/`get`/`ls`/`label`/`send`/`read`/`rm` 为 `5000 ms`，`run`/`kill` 为 `15000 ms`；通过可注入 `CliRunner` 接口供单测 Mock）。
- 长连接流式订阅：`spawnEvents(team, { signal, onEvent, onError })` 使用 `child_process.spawn("hc", ["events", "--json", "--label", "pi_bot_team=" + team], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })` 逐行解析 NDJSON，绑定 `AbortSignal` 销毁子进程，并通过可注入 `StreamRunner` 接口支持离线测试。
- 错误解析：优先解析 `stderr` JSON `{ error: { kind: string, message: string, hint?: string } }`，非 JSON 时保留裁剪后的原始文本为 `message`。
- 退出码到错误类型映射（对照 `hc --skill` 契约）：

| 退出码 | 错误 `kind` | `manager.ts` 处理策略 |
|---:|---|---|
| `3` | `not_found` | 标记 Bot 为 `crashed`/`stopped` 并触发对账 |
| `7` | `needs_target` | 参数校验异常，向上抛出 `Error` |
| `9` | `blocked` | `bot_send` 返回 `queued_target_blocked`，不重试、不传 `--force` |
| `10` | `status_mismatch` | `hc send --if idle` 并发切换时降级为 `queued_busy`，交 `agent_end` + 5 s 巡检 |
| `11` | `finished` | `bot_send` 返回 `target_finished`，标记 Bot 结束并告警 Coordinator |
| 其他非 0 | `hc_error` / `timeout` | 记录诊断并向上返回结构化失败，不吞错 |

- 关键命令与预期字段：
  - `hc server status --json` → `{ core: { id }, version, live, pid }`
  - `hc run --bg --json --name <hc_name> --cwd <child_cwd> --outlive-parent --no-notify --label ... -- pi ...` → 提取新 `address` / `id` 作为 `terminal_id`
  - `hc get <t> --json` → `{ address, state, status, turn, cwd, foreground, labels }`
  - `hc ls --json` → `{ terminals: Array<{ address, agent, state, status, cwd, where, labels? }> }`
  - `hc label <t> --json k=v ...`
  - `hc send [--if idle] --json <t> <text>`（硬断言永不包含 `--force`）
  - `hc read --lines <n> --json <t>`
  - `hc kill --json <t>`、`hc rm --json <t>`
  - `hc events --json --label pi_bot_team=<team>`（NDJSON 流，供 Phase 2 `dashboard.ts` 使用）

#### `herdr-app-client.ts`

- 执行方式：`child_process.execFile("herdr-app", args, { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 })`（通过可注入 `CliRunner` 供单测 Mock），绝不执行无参 `herdr-app`。
- 版本与窗口可用性探针：
  1. `herdr-app --version`（单会话缓存）：解析版本号，若 `ENOENT` 则降级 `{ available: false, reason: "herdr_app_unavailable" }`；若版本号 `< 0.1.21` 则降级 `{ available: false, reason: "herdr_app_version_unsupported" }`（走纯 `hc` 模式，不抛错中断）。
  2. `herdr-app status`：若 `ENOENT`、退出码非 0 且错误信息表明无运行窗口/IPC 连接失败（或运行期 `do` 突遇窗口关闭连接断开），返回 `{ available: false, reason: "herdr_app_unavailable" }` 跳过 GUI 动作；若 `herdr-app do` 返回 `{ error: "..." }` 且为未知命令/参数校验错误，则直接抛出 `PiBotError`。
- 命令参数传递（`execFile` 原始 argv，无 Shell 引号）：`["do", cmd, JSON.stringify(payload)]`：
  - `space.new`: `{ name, folder, tab: "control", argv?, focus: false }` → `{ space, tab, pane, terminal }`
  - `space.close`: `{ id, confirmed: true }`
  - `space.select`: `{ id }`
  - `tab.new`: `{ space, name, folder, argv?, focus: false }` → `{ tab, pane, terminal }`
  - `tab.select`: `{ id }`
  - `agent.focus`: `{ terminal }`
  - `herdr-app ls` → `{ spaces: [...] }`（用于核对 Space/Tab 存活）

### 6.3 模块运行时约束（Node v24 原生 TS 与测试加载）

1. **相对导入与 Node v24 类型剥离约束**：`extensions/pi-bot/` 与 `extensions/_shared/` 所有相对导入必须带显式 `.ts` 扩展名、使用 `import type` 导入类型、禁止使用非可剥离 TS 语法（如 `enum`、`namespace`、构造函数参数属性）。
2. **`dashboard.ts` 独立执行约束（Phase 2）**：由 `node <abs_path_to_dashboard.ts> --team <team> [--root <PI_BOT_ROOT>]` 启动（路径通过 `fileURLToPath(new URL("./dashboard.ts", import.meta.url))` 计算）；严禁在运行时导入 `typebox` 或 `@earendil-works/pi-coding-agent`（仅导入 Node 标准库、`store.ts`、`hc-client.ts`、`herdr-app-client.ts`、`manager.ts`）。
3. **`dashboard.ts` 交互与终端生命周期（Phase 2）**：启动进入 alternate screen + raw stdin mode；支持 `Up`/`Down` 选行、`Tab` 在 Bot/任务/事件三区切换、`f` 调 `herdr-app do agent.focus`、`k` 弹出确认提示按 `y` 确认（`n`/`Esc` 取消）后委托 `manager.stopBot`（继承双重所有权与 worktree 保留规则）、`t` 打开当前任务详情弹窗、`m` 打开当前消息/事件详情弹窗（均按 `Esc` 关闭）、`r` 强制刷新、`q`/`Ctrl+C`/`SIGTERM` 恢复终端状态并退出；监听 `stdout` `resize` 重绘；消费 `hc-client.ts` 的 `spawnEvents` NDJSON 流并在断流时自动退回 3 s 定时轮询。
4. **`index.test.ts` 加载策略**：`extensions/pi-bot/__tests__/test-utils.ts` 在 Phase 1A 先导出纯 Node 夹具（`Mock CliRunner`/`StreamRunner`、临时 `PI_BOT_ROOT`）；Phase 1B 新增惰性 `loadExtensionModule()`，仅在调用该函数时动态加载本机 Pi 全局包目录的 `jiti` 并别名映射 `@earendil-works/pi-coding-agent` 与 `typebox`，确保 Phase 1A 纯 Node 测试不急切依赖全局 Pi 安装目录。

### 6.4 增量分阶段交付与检查点（Phasing & Checkpoints）

- **Phase 1A（存储层 + CLI 客户端 + 离线单测）**：
  - 交付：`store.ts`、`hc-client.ts`、`herdr-app-client.ts`、`__tests__/test-utils.ts`（纯 Node 夹具部分）及 `store.test.ts`、`hc-client.test.ts`、`herdr-app-client.test.ts`。
  - 检查点：`npm test` 全部通过（纯离线，零真实 CLI 调用）。
- **Phase 1B（编排器 + 扩展入口 + 离线集成测试 + 实机冒烟）**：
  - 交付：`manager.ts`、`index.ts`、`__tests__/test-utils.ts`（新增惰性 `jiti` 加载器）及 `manager.test.ts`、`index.test.ts`。
  - **与 Phase 2 明确解耦**：Phase 1 中 `init_team` 建 Space 时 `control` Tab 启动普通 shell（不调用尚未实现的 `dashboard.ts`）；调用 `open_dashboard`、`/bot focus dashboard`、`isolation: "worktree"`、`remove_worktree: true` 或 `profile` 时返回明确 fail-closed 提示（`"available in Phase 2"`）。
  - 检查点：
    1. 离线验证：`npm test` 全部通过（Mock `CliRunner` + 临时 `PI_BOT_ROOT`）；
    2. 独立实机冒烟（非离线测试）：在真实 `herdr-core` + `herdr-app` 下验证「主 Pi 建 `bot:<team>` Space → `hc run --bg` 拉起 1 个 `mode: "edit"`（`coder`）+ 1 个 `mode: "readonly"`（`reviewer`）Pi Bot → 创建 2 个任务 → Bot A/B 互发消息协作 → 回传主会话 → 安全回收团队」。
- **Phase 2（`dashboard.ts` 看板 + 共享 `worktree.ts` 抽离 + Profile/`MEMORY.md` + 文档同步）**：
  - 交付：抽离 `extensions/_shared/worktree.ts` 并改造 `extensions/mini-subagent/worktree.ts` 为重导出层；实现 `dashboard.ts`、`worktree` 4 字段持久化与 `hc kill -> await finished -> hc rm -> cleanup` 链路、Profile 加载与 `MEMORY.md` 注入；补齐 `dashboard.test.ts` 与 `worktree-integration.test.ts`；同步更新 [README.md](../README.md) 与 [maintenance-log.md](maintenance-log.md)。
  - 检查点：`npm test`（`shell-guard` + `mini-subagent` + `pi-bot` 全部离线测试）0 失败 + 真实 `herdr-app` 看板与 `worktree` 脏树保留/干净树自动清理实机冒烟。
- **Phase 4（验收、自检、任务重派、预设编排与看板运维增强 — 已实现）**：
  - **`/bot diff <name> [--team <t>]` & `/bot summary [team]`**：严格只读（不触发 `reconcileTeamState` 与任何清理）；`inspectBotDiff` 区分 `ok`/`missing_worktree`/`missing_path`/`non_git`/`inspect_error`，输出 `head_moved`、`dirty` 与整块脱敏后的 `diff --stat`；`summarizeTeam` 聚合团队 Bot、任务统计、artifacts 与 worktree 摘要。
  - **`/bot doctor [team]`**：严格只读巡检 `bot_crashed`、`bot_cleanup_pending`、`bot_terminal_missing`、`task_blocked`、`task_orphaned`、`unread_backlog`（>= 5）、`worktree_changes`、`gui_headless`/`gui_space_missing`、`hc_unavailable`（`hc_status: "unknown"`），每条均给出具体 `/bot` 修复命令。
  - **`/bot retry <task_id> [--assignee <name>] [--team <t>]`**：仅 Coordinator 且 `active` 团队可用；在 `DAG -> task` 锁内原子校验 `team_epoch`、`dispatch_version` 与可重试状态（`blocked`/`cancelled`/属主非 live 的 `in_progress`）；依赖已满足时要求目标属主必须 `live`（否则原样拒绝并提示 `/bot restart` 或 `--assignee`），重置为 `pending`、写入新 `pending_dispatch` 与 `guard_reset_at` 并仅重置相关 `pair_guard_reset_at`；同步修复 `restartBot` 使用合法 `MessageType: "task"` 且发送失败时不误报 `resumed_task_id`，以及 `blockTasksAndAlert` 锁内重验归属/状态防覆盖重派。
  - **`/bot preset [list | <name> [--team <t>]]`**：内置 `dev-pair` 与 `review-squad`，并支持 `~/.pi/bots/presets/<name>.json` 自定义预设（限 `presets/` 子目录 `realpath` 防穿越、<= 64 KB 普通文件、未传 `profile` 时强制显式 `mode`、禁止覆盖内置预设、跳过配置一致的活跃 Bot 实现幂等启动、冲突/超容/`closed` 团队预检拒绝）。
  - **`dashboard.ts` Phase 4 增强（保持纯 Node）**：新增 `d`（只读 Diff 弹窗）、`D`（只读 Doctor 弹窗）、`x`（绑定 `team+epoch+dispatch_version` 的二次确认重试，只读/非 Coordinator/切团队自动拒绝或取消）、`l` 整块 `redactMultiline` 脱敏与跨团队异步防串态、顶栏 `⚠ N alerts` 徽标与按团队记录的升高单次 `\x07` 提示音（首次加载、切团队及刷新异常均不误响，外部文本控制符全剥离）。

### 6.5 具体测试矩阵（`node:test` + `node:assert/strict`）

所有测试均为离线可重复执行，覆盖正常路径、边界/失败路径与清理路径：

1. **`store.test.ts`**：分片文件布局初始化、`PI_BOT_ROOT` 隔离与路径穿越正则/`isInside` 校验；每文件锁争用、空锁 1000 ms 宽限期、基于兄弟 `.reclaim.lock` 的互斥僵尸锁回收（重读 token/state 确认、防双回收误删活锁）、释放前循环内 token 复核与模拟 `EPERM`/`EBUSY` 的 `renameSync` 重试；广播任务预算按展开收件人数预检、广播 `max_hops` 超限整批拒绝；忽略 `.tmp.*`/`.lock` 防御性读取；`sendMessage` 在 `.send.lock` 下按 `id/ts_ms` 幂等；`pruneMailbox` 保留 `pending_dispatch` 消息；60 s 默认锁 TTL 与 `lock_timeout` 的 `holder_pid`/`age_ms` 详情；`.reclaim.lock` 过期回收；`BotMessage.body` > 16 KB 拒绝；8 KB UTF-8 多字节（中文）安全截断与 `body_offset` 续读；`bot_inbox` 组合 `task_id` + `limit` + `mark_read: true` 仅将返回消息 ID 写入 `read/<self>.json`；超过 500 封已读邮件裁剪不复活未读消息；防循环三重守卫与持久化水位线（省略 `reply_to` 复用 `task_id` 计数、`max_hops` 超限、单任务 24 条上限、8 条交替消息 4 来回乒乓熔断、仅 Coordinator 重置水位线）；`events/` 超过 2000 个文件自动裁剪；Phase 2 追加 `ProfileConfig` 校验与优先级、`MEMORY.md` 确定性路径隔离与 `<= 8 KB` UTF-8 截断测试。
2. **`hc-client.test.ts`**：`HC_TERMINAL_ID`/`HC_TERMINAL_SOCKET` 缺失门控；`hc server status` 异常、版本过低拒绝与单会话缓存/错误失效；全部 5 个退出码（`3/7/9/10/11`）精准映射；非 JSON `stderr` 回退；`hc send` 5000 ms 超时错误处理；`spawnEvents` NDJSON 分片逐行解析与 `AbortSignal` 销毁子进程；断言任何调用均永不发射 `--force`、`server stop`、`server restart`。
3. **`herdr-app-client.test.ts`**：`--version` 校验与 `< 0.1.21` 降级为 `herdr_app_version_unsupported`；`space.new`/`tab.new`/`tab.select`/`agent.focus`/`space.close` `execFile` 原始 argv 构造；`ENOENT` 与窗口关闭/中断返回 `{ available: false }` 降级；非法参数错误按 `PiBotError` 抛出；断言绝不调用无参 `herdr-app`。
4. **`manager.test.ts`**：`discoverIdentity` 的 `instance_id` 双向严格匹配（无实例记录的 edit bot 对带实例标签的终端 fail-closed）、团队创建（省略 `team` 默认 `"default"`）/重连对账（更新 `coordinator_terminal_id` 与重启后 `core_id`、校验 `herdr-app ls` 补建已删 `space_id`、`hc ls` 缺 `labels` 回退 `hc get`、识别已死 Worker 并将 `in_progress` 任务标 `blocked`）；Bot 名正则、保留名（`coordinator`/`all`/`dashboard`/`control`）与 32 字符复合名长度校验；启动前 `starting` 占位、6 活跃 Bot 上限与同仓/重叠目录无 worktree `mode: "edit"` `<= 1` 限制（允许同仓 `mode: "readonly"`）；`idle`（`--if idle` + 退出码 10 降级）vs `done`（不加 `--if idle` + 超时降级）vs `working` vs `blocked`/`error`/`finished` 全分支投递；Worker 唤醒 3 次上限 + 退避防重试风暴与 `hc get` `blocked`/`error` 跳过；Coordinator `wait_ms` 命中/超时/`AbortSignal` 与 Worker 传 `wait_ms` 拒绝；`to: "all"` 仅限 Coordinator 且排除自身；Worker `bot_task(update)` 字段与归属限制；`tasks/.dag.lock` 并发 DAG 环检与 `pending_notify` 原子翻转单次解锁派发、完成清除 `pi_bot_task` 标签；双重所有权拒绝误杀非托管终端/Space；`hc run` 失败/结果未知回滚与 `pi_bot_instance` 对账（无法确认保留 `cleanup_pending`）、`close_team` 先写 `closing` 排空与 `closed` 保留、`team_epoch` 默认/递增与拒绝 `closing` 初始化、`cleanup_pending` 占用槽位/重试回收、Worker 实时身份复核与旧实例防越权、`pending_dispatch` 幂等重试/水位线刷新、只读 Worker 禁止 edit 子 Bot；`close_team` 保留 `status: "closed"` `team.json` 与同名重启。
5. **`index.test.ts`**：通过 `test-utils.ts` 惰性 `jiti` 加载扩展；校验 4 工具与 `/bot` 注册及序列化 JSON Schema `<= 4.5 KB`；非 `hc` 环境加载不报错但调用控制动作 fail-closed；Worker 基于 `hc get` 标签自识别与 `before_agent_start` 注入 `pi_bot_worker` 及 `<pi_bot_memory>` 段落；`/bot` 引号参数、`--readonly` 与多词 `send` 解析及错误提示；Coordinator `fs.watch` 防抖去重唤醒；`session_shutdown` 释放 watcher/定时器/状态栏且不杀 `--outlive-parent` Bot；只读 `tool_call` 守卫为默认拒绝白名单（未知工具与来源未校验的搜索工具亦拦截），身份未确认时仅放行 4 个核心只读工具，`PiBotError` 以结构化 `isError` 结果失败关闭。
6. **`dashboard.test.ts`（Phase 2）**：Bot/任务/事件三区渲染（含 `cancelled` 状态与中文宽度安全裁剪）；`Up`/`Down`/`Tab`/`t`（任务详情）/`m`（消息详情）/`Esc`/`f` 交互；`k` 后按 `y`/`n` 确认且经 `manager.stopBot` 执行所有权与 worktree 检查；`spawnEvents` 断流退回 3 s 轮询；`q`/`SIGTERM` 恢复终端模式。
7. **`worktree-integration.test.ts`（Phase 2）**：临时 Git 仓库实测共享 `extensions/_shared/worktree.ts` 与 `mini-subagent/worktree.ts` 兼容重导出；验证 `team.json` 持久化 `{ worktree_path, child_cwd, base_head, repo_root }` 后模拟 Coordinator 重启回收；验证 `hc kill -> await finished -> hc rm -> cleanup` 顺序；验证干净树自动删除、脏树/未跟踪/忽略产物/新提交/锁定树默认保留；验证对已 `stopped`/`crashed` Bot 再次执行 `stop --remove-worktree` 直接清理残留树，以及拒绝 `all`/`close_team` 传 `remove_worktree: true`；验证未知启动结果按 `pi_bot_instance` 探测回收、失败 kill 保留 `cleanup_pending` 与工作树、`reconcileBotsWithHc` 对确认消失的 `cleanup_pending` 仅清理干净树。

## 2027-01-02 审计修订

创建、改派、依赖解锁及重试共用派发检查。在任务锁内核对版本、消息 ID、目标实例和依赖，再利用邮箱的幂等写入保存消息。明确拒绝会将仍待派发的任务转为 blocked，存储异常保留重放信息。唤醒返回后重新核对任务、团队和实例，避免迟到回调覆盖新状态。创建与更新返回落盘后的快照。

看板停止和重启确认绑定团队、团队代次、实例与终端。切队取消确认，管理器执行前再次核验。终端实例标签与记录必须一致，旧记录仅在双方均无实例时兼容。团队列表的 wt（existing_worktrees）表示仍存在的工作树数量，脏状态由 /bot doctor 或 /bot diff 检查。
