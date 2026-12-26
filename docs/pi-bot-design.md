# `pi-bot` 架构设计草案（基于 Herdr 的多 Bot 联动扩展）

> 状态：**设计草案（待评审拍板）**  
> 目标源码目录：[extensions/pi-bot/](../extensions/pi-bot/)  
> 运行基线：Windows、Node.js v24、`@earendil-works/pi-coding-agent@1.11.0`、本地 `herdr` CLI（需在 `HERDR_ENV=1` 下启用 Herdr 托管能力）。

---

## 1. 架构定位与核心决策

将 Grok Bot 的“命名常驻 Bot + 多 Bot 联动协作 + 任务与状态可见”理念落到本机 Pi + Herdr 生态中，与本仓现有 [mini-subagent](mini-subagent-design.md) 形成清晰分层：

| 对比维度 | `mini-subagent`（已有） | `pi-bot`（本方案） |
|---|---|---|
| 角色定位 | 进程内隐形“临时工”（短任务、用完即丢） | Herdr 独立 Workspace 内的“可视化常驻 Bot 团队” |
| 运行载体 | 同进程 `createAgentSession()` | Herdr 独立 Workspace / Tab / Pane 中运行的真实 `pi` 会话 |
| 通信方式 | 仅父 → 子单向派活（`agent_send`） | 中心协调 + Bot 间点对点信箱通信（可围绕多任务联动） |
| 可观测与人工介入 | 依赖 `agent_status` / `/agents` 摘要 | 独立任务面板 + Bot 管理 TUI，随时一键 `focus` 切入任意 Bot 终端人工接管 |
| 持久化 | 纯内存，父会话结束即销毁 | 本地持久化 Bot Profile、`MEMORY.md`、任务看板与消息审计日志 |

### 核心设计决策（已与用户对齐）

1. **协调模式**：默认 **Coordinator 主导 + 允许 Bot 点对点通信**。主 Pi 会话作为 Coordinator 拆解任务、汇总结果；同队 Bot 之间可通过 `bot_send` 互相交接/求助/评审；默认仅 Coordinator 具备 `can_spawn: true`，防止 Worker 递归套娃失控。
2. **首版 Agent 范围**：首版聚焦 **纯 `pi` Bot 联动**（数据结构预留 `kind` 字段，后续可平滑扩展 `codex` / `claude` 等异构 Herdr Agent）。
3. **独立 Workspace + 任务与 Bot 管理面板**：团队独占一个独立 Herdr Workspace（不污染用户当前开发 Workspace），内置实时终端版 **任务面板 & Bot 管理 TUI**，以及 `/bot` 斜杠命令和主会话状态栏提示。
4. **控制面 / 数据面分离**：
   - **控制面走 Herdr CLI**：创建独立 Workspace/Tab/Pane、注入环境变量、启动 `pi`、检测状态（`idle`/`working`/`blocked`/`done`）、轻量唤醒、焦点切换与桌面通知。
   - **数据面走本地结构化文件总线**：所有任务状态、Bot 登记表与点对点消息落在本地原子文件 / 追加式 JSONL 信箱中，彻底规避终端回滚截断、Windows 中文粘贴编码损坏及并发抢输入问题。

### 明确不做（首版反目标）

- **不新建 Web 前端 / 常驻 HTTP 服务**：面板采用零外部依赖的纯 Node.js ANSI 终端 TUI，直接跑在独立 Workspace 的 Control Pane 内。
- **不直接调用 `herdr worktree create`**：该命令会生成独立关联 Workspace，导致 Bot 脱离 `bot:<team>` 统一工作区；需要并行写代码隔离的 Bot 复用本仓 [worktree.ts](../extensions/mini-subagent/worktree.ts) 契约（短路径 `<drive>:\.pi-wt\<id>`、固定 `baseHead`、关闭 `fsmonitor`），将结果路径作为 `--cwd` 传给 Herdr Pane。
- **不做无上限递归通信**：所有跨 Bot 消息链路强制携带 `hop` / `max_hops` 上限，超限自动停手并通知人工。

---

## 2. 独立 Workspace 拓扑与面板设计

用户主 Pi 会话保持在原开发 Workspace 不动；当团队初始化时，扩展调用 `herdr workspace create --label "bot:<team>" --no-focus` 创建独立团队 Workspace：

```text
Herdr Workspace: bot:<team>
├── Tab 1: control（管理台）
│   └── Pane 1: Live Dashboard TUI（node dashboard.ts --team <team>）
│       ├── [Bot 管理区]  Bot 名称 / 角色 / 实时状态 / 当前任务 / 未读数 / Worktree
│       ├── [任务面板区]  任务 ID / 状态(pending|in_progress|review|blocked|done) / 负责人 / 依赖
│       ├── [通信事件流]  最近跨 Bot 消息 (architect -> coder [task], coder -> reviewer [handoff]...)
│       └── [快捷键操作]  f:切屏聚焦Bot  k:停用Bot  t:任务详情  m:消息详情  r:刷新  q:退出
├── Tab 2: bots（运行区，最多 4 Pane 自动合理横纵分屏）
│   ├── Pane A: coder     (PI_BOT_NAME=coder,    PI_BOT_TEAM=<team>)
│   ├── Pane B: reviewer  (PI_BOT_NAME=reviewer, PI_BOT_TEAM=<team>)
│   └── Pane C: tester    (PI_BOT_NAME=tester,   PI_BOT_TEAM=<team>)
└── Tab 3: bots-2（超过 4 个 Bot 时自动新建，避免窄列不可读）
```

### Herdr 原生 UI 联动

- 每个 Worker Pi 启动后，扩展利用 `HERDR_PANE_ID` 上报状态与元数据：
  - `herdr pane report-agent`：精确同步 `idle` / `working` / `blocked` 状态（即使本机尚未安装 `herdr integration install pi` 也能可靠工作；若已安装则通过独立 `--source pi-bot` 互补）。
  - `herdr pane report-metadata`：在 Herdr 侧边栏与 Pane 标题栏直接展示 Bot 角色、当前 `task_id` 和未读信件数。
- 当任一 Bot 进入 `blocked`、达到 `max_hops` 或任务全部完成时，调用 `herdr notification show` 触发系统通知；用户主 Pi 状态栏同步展示 `🤖 <team>: <running>/<total> bots · <done>/<all> tasks`。

---

## 3. 单一数据源与跨 Bot 通信协议

### 3.1 本地持久化目录（Single Source of Truth）

默认根目录 `~/.pi/bots/`（支持环境变量 `PI_BOT_ROOT` 覆盖，便于离线测试隔离）：

```text
~/.pi/bots/
├── profiles/                      # 可复用的持久 Bot 画像
│   └── <profile>.json             # { name, role, systemPrompt, model, thinking, isolation, canSpawn }
├── memory/
│   └── <bot_or_profile>/
│       └── MEMORY.md              # 按 Bot 隔离的长期记忆（Worker 启动时自动注入）
└── teams/
    └── <team>/
        ├── team.json              # Workspace/Tab/Pane 映射、Bot 注册表、managed 标记
        ├── tasks.json             # 多任务看板（原子写 temp + rename + 轻量锁文件）
        ├── events.jsonl           # 全局只追加事件日志（供面板实时渲染）
        ├── mailboxes/
        │   ├── coordinator.jsonl  # 发给主会话的消息（只追加）
        │   ├── coder.jsonl        # 发给 coder 的消息（只追加）
        │   └── reviewer.jsonl
        └── cursors/
            ├── coordinator.json   # 各成员独立已读偏移，避免改写 jsonl 产生竞态
            └── coder.json
```

### 3.2 消息结构（`mailboxes/<target>.jsonl`）

```ts
interface BotMessage {
  id: string;                      // 如 "m_01J..."
  ts: string;                      // ISO-8601
  from: string;                    // "coordinator" | "<bot_name>"
  to: string;                      // "coordinator" | "<bot_name>" | "all"
  task_id?: string;                // 关联的任务面板条目
  reply_to?: string;               // 关联的上一条消息 ID
  type: "task" | "reply" | "question" | "handoff" | "status" | "blocked";
  body: string;                    // 正文（UTF-8 无损存储，不经终端粘贴）
  artifacts?: string[];            // 关联文件/补丁/日志路径
  hop: number;                     // 当前传递跳数
  max_hops: number;                // 默认 6
}
```

### 3.3 双态投递与自动唤醒流程

1. **写盘优先**：发送方调用 `bot_send` 时，先校验 `hop <= max_hops` 与目标成员存在性，将消息原子追加写入目标 `mailboxes/<to>.jsonl` 及 `events.jsonl`。
2. **目标为 Worker Pi Bot**：
   - 查询 `herdr agent get <herdr_name>` 实时状态：
     - **`idle` 或 `done`**：立即调用 `herdr agent prompt <herdr_name> "[pi-bot] Unread mail in bot_inbox. Read and handle now."`（纯 ASCII 短口令，完全规避中文编码与大段粘贴截断）。
     - **`working`**：**不往终端注入按键**，避免破坏对方当前执行流；对方 Worker 内的 `pi-bot` 扩展在 `agent_end` 钩子自动比对 `mailboxes/<self>.jsonl` 与 `cursors/<self>.json`，发现未读即通过 `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` 自动接续处理。
     - **`blocked`**：消息安全留在信箱，同时向发送方返回 `delivery: "queued_target_blocked"`，并可发桌面通知提示人工介入。
3. **目标为 Coordinator（主会话）**：
   - 写入 `mailboxes/coordinator.jsonl`；主会话的 `pi-bot` 扩展通过 `fs.watch`（带防抖）+ `agent_end` 兜底感知未读，空闲或轮次结束后以精简 `followUp` 唤醒主会话汇总/决策（并按消息 ID 去重，防止重复触发）。

---

## 4. 工具与命令契约（4 工具 + 1 命令）

延续本仓精简工具面原则（总 Schema 控制在 ~2.5 KB 内）：

### 4.1 四个模型工具

1. **`bot_manage`**（团队与 Bot 生命周期管理）
   ```ts
   {
     action: "init_team" | "start" | "stop" | "status" | "focus" | "open_dashboard" | "close_team",
     team?: string,                    // 默认当前活跃团队
     name?: string,                    // Bot 名称，符合 Herdr 规则 [a-z][a-z0-9_-]{0,31}
     profile?: string,                 // 可选加载 ~/.pi/bots/profiles/<profile>.json
     role?: string,                    // 职责说明（写入系统提示与面板）
     cwd?: string,                     // 默认主会话 cwd
     isolation?: "none" | "worktree",  // 默认 "none"；"worktree" 复用短路径安全建树
     model?: string,                   // 可选透传给 pi 的模型参数
     thinking?: string,                // 可选透传给 pi 的 thinking 级别
     can_spawn?: boolean,              // 默认 false（仅 coordinator 允许设为 true）
     remove_worktree?: boolean,        // stop 单 Bot 时可选显式强删干净/已注册 worktree
     include_output?: boolean          // status 单 Bot 时可选附带最近终端输出（herdr agent read）
   }
   ```
2. **`bot_task`**（多任务面板管理）
   ```ts
   {
     action: "create" | "list" | "get" | "update",
     task_id?: string,
     title?: string,
     description?: string,
     assignee?: string,                // 指定负责 Bot（可选自动向其发 task 消息）
     depends_on?: string[],            // 依赖任务 ID 列表；前置未 done 时标明阻塞依赖
     status?: "pending" | "in_progress" | "review" | "blocked" | "done" | "cancelled",
     note?: string,                    // 追加进度备注或阻塞原因
     artifacts?: string[],             // 产出文件路径
     notify_assignee?: boolean         // create/assign 时默认 true，自动发信唤醒负责 Bot
   }
   ```
3. **`bot_send`**（Bot 间与主从通信）
   ```ts
   {
     to: string,                       // 目标 Bot 名称、"coordinator" 或 "all"
     body: string,
     type?: "task" | "reply" | "question" | "handoff" | "status" | "blocked",
     task_id?: string,
     reply_to?: string,
     artifacts?: string[],
     wait_ms?: number                  // 可选 0–30000 ms，短等待对方回信（超时不中断对方）
   }
   ```
4. **`bot_inbox`**（读取信箱与协作线程）
   ```ts
   {
     unread_only?: boolean,            // 默认 true
     task_id?: string,                 // 按任务 ID 查看该任务下的全部消息往来
     mark_read?: boolean,              // 默认 true
     limit?: number                    // 默认 20，单次返回 UTF-8 限长 <= 8 KB
   }
   ```

### 4.2 人工命令 `/bot`

- `/bot` / `/bot status`：查看团队、Bot 状态与任务概览。
- `/bot init [team]`：创建/连接独立 `bot:<team>` Workspace 并打开 Dashboard。
- `/bot start <name> [--profile <p>] [--role "..."] [--worktree]`：拉起一个 Pi Bot。
- `/bot tasks`：打印当前任务面板。
- `/bot send <name> <message>`：人工直接给某个 Bot 发消息。
- `/bot inbox`：查看主会话收件箱。
- `/bot focus <name|dashboard>`：调用 Herdr 将焦点切到指定 Bot Pane 或管理台。
- `/bot stop <name|all>` / `/bot destroy`：停止 Bot 或解散团队（严格只关闭本扩展创建的 Pane/Workspace）。

---

## 5. 安全边界与资源护栏

1. **Herdr 环境门控**：调用任何控制动作前校验 `process.env.HERDR_ENV === "1"`；不在 Herdr 内时清晰报错提示，不操作外部会话。
2. **所有权严格校验**：只允许关闭 `team.json` 中标记 `managed: true` 且由本扩展创建的 Workspace / Tab / Pane；绝不关闭用户主 Workspace 或人工打开的终端。
3. **默认禁递归拉人**：Worker Bot 若 `can_spawn !== true`，调用 `bot_manage(action="start"|"init_team"|"close_team")` 直接 fail-closed 拒绝，只能操作 `bot_send`、`bot_inbox`、`bot_task(list|get|update)` 和 `bot_manage(status)`。
4. **上限控制**：单团队默认上限 **6 个活跃 Bot**；单条消息链 `max_hops = 6`；并发写 `tasks.json` 使用锁文件 + 原子替换，防止多 Bot 同时更新看板丢数据。
5. **Worktree 安全清理**：复用 [worktree.ts](../extensions/mini-subagent/worktree.ts) 的全部 P0 规则——有未提交修改、未跟踪文件或新提交的 worktree 默认保留并在任务面板与关闭结果中展示路径与 `diff_stat`，绝不静默 `rm -rf`。

---

## 6. 仓库目录与分阶段实施计划

```text
F:\ai-project\my-pi-extentions\extensions\pi-bot\
├── index.ts              # 扩展入口：4 工具、/bot 命令、Worker/Coordinator 双角色钩子、状态栏
├── herdr-client.ts       # herdr CLI JSON 封装（execFile，零 shell 拼接，完整错误码解析）
├── store.ts              # team.json / tasks.json / mailboxes / cursors / profiles 原子存储与锁
├── manager.ts            # 团队编排、独立 Workspace 拓扑分配、双态投递、防死循环与安全清理
├── dashboard.ts          # 独立 Control Pane 实时终端 TUI（Bot 管理 + 任务面板 + 消息流 + 快捷键）
└── __tests__\
    ├── store.test.ts         # 原子写、并发锁、信箱游标、hop 上限、分页截断
    ├── herdr-client.test.ts  # CLI 参数拼装、JSON 解析、错误码处理（agent_blocked/stalled/timeout）
    ├── manager.test.ts       # 独立 Workspace 拓扑、双态唤醒(idle vs working vs blocked)、权限禁套娃、安全回收
    └── index.test.ts         # 工具注册、Coordinator/Worker 双模式钩子、agent_end 自动拉信箱
```

### 实施节奏

- **Phase 1（核心闭环 + 全离线测试）**：实现 `herdr-client.ts`、`store.ts`、`manager.ts`、`index.ts` 及全套 `npm test` 离线测试（Mock Herdr CLI），跑通「主 Pi 建独立 Workspace → 拉起 2 个 Pi Bot → 建多任务 → Bot A/B 互发消息协作 → 回传主会话」端到端冒烟。
- **Phase 2（管理面板 + Worktree + Profile 增强）**：补齐 `dashboard.ts` 交互式任务面板 & Bot 管理 TUI、复用 `worktree.ts` 写隔离、完善 Bot Profile 与 `MEMORY.md` 持久化，并更新 [README.md](../README.md) 与 [maintenance-log.md](maintenance-log.md)。
- **Phase 3（按需扩展）**：支持混编 `codex` / `claude` 异构 Bot、跨机 `herdr --machine` 协作、定时巡检 Routine。
