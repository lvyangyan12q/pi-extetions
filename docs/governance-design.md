# 三扩展统一治理设计（`extensions/_shared`）

> 适用范围：`shell-guard`、`mini-subagent`、`pi-bot` 共用的依赖契约、轮询熔断、写作用域、只读白名单与诊断格式。各扩展自身的架构见 [shell-guard-design.md](shell-guard-design.md)、[mini-subagent-design.md](mini-subagent-design.md)、[pi-bot-design.md](pi-bot-design.md)；变更记录见 [maintenance-log.md](maintenance-log.md)。
>
> 硬约束：治理层不新增模型工具、不新增全局 `governance.json`、不在 `systemPromptOptions.sections` 里放动态计数（保护长会话的前缀缓存）。

## 1. 两层依赖契约

```text
extensions/_shared/
├─ core/                 # 纯 Node 内置模块，零运行时外部依赖
│  ├─ repo-scope.ts      # 路径规范化、物理工作树根、写作用域重叠、pi-bot 编辑作用域无锁探测
│  ├─ utf8.ts            # 按字节分页/裁剪，不切坏多字节字符
│  ├─ poll-guard.ts      # 轮询熔断器（纯逻辑，无 I/O）
│  ├─ retry-guard.ts     # 同类命令连续失败熔断器：命令键归一化、错误签名归一化（纯逻辑，无 I/O）
│  ├─ tool-policy.ts     # 只读默认拒绝白名单
│  ├─ diagnostics.ts     # 统一诊断格式、脱敏、会话级环形缓冲
│  └─ display.ts         # 终端可见宽度、CJK/emoji 安全裁剪、控制序列剥离（Widget/看板共用）
└─ pi/                   # Pi SDK 薄适配层，仅入口文件可引用
   ├─ governance.ts      # 注册表 + 生命周期钩子（按 sessionId 隔离状态）
   ├─ prompt-section.ts  # 系统提示词分区写入
   └─ capabilities.ts    # 当前激活工具的能力探测
```

| 规则 | `core/` | `pi/` |
|---|---|---|
| 允许的 import | 仅 `node:*` 与同目录 `./` 模块 | `node:*`、`../core/*`、**type-only** 的 `@earendil-works/pi-coding-agent` |
| 禁止 | SDK、`typebox`、任何扩展目录 | `typebox` 的运行时引用、提及具体扩展名 |
| 其他 | 无 `index.ts` 桶文件 | 无 `index.ts` 桶文件 |

- `_shared/core/repo-scope.ts` 被 `_shared/worktree.ts` 复用，三扩展不再各自维护 `comparablePath`/`utf8ByteLength` 等副本。
- `_shared/core/display.ts`（`displayWidth` / `clipDisplayWidth` / `stripControlSequences`）是唯一的终端宽度原语：`pi-bot/dashboard.ts` 删除了本地副本改为引用，`mini-subagent` 的进度 Widget 与 `/agents view` 覆盖层所有行先剥离控制序列、再按可见宽度裁剪，着色只包整行。
- 扩展之间**互不 import**；`shell-guard/scope-guard.ts` 与 `guard-only.ts` 不得出现其他扩展的工具名（`grep` 可校验）。
- 以上约束由 [`governance.test.ts`](../extensions/_shared/__tests__/governance.test.ts) 的静态检查固化：违反即测试失败。
- **子集加载**：三个扩展可任意组合加载；`governance.test.ts` 同时验证三扩展同进程注册时共享同一份会话账本。
- **`context-trim`（第四个扩展，2026-12-29）** 只消费 `_shared/core/utf8.ts`（`clipUtf8Head` / `clipUtf8Tail` / `utf8ByteLength`），不挂治理账本（无轮询/重试/诊断）；“扩展互不 import”静态检查名单已纳入，四扩展离线冷加载 0 报错。

**共享状态注册表**（`pi/governance.ts`）：`registerGovernance(pi)` 返回按 `sessionId` 取状态的访问器，注册表挂在 `globalThis[Symbol.for("my-pi-extensions.governance.v1")]`，因此 ESM 与 jiti 双重求值同一文件也只会有一个实例。状态在 `session_shutdown` 时删除；访问会懒创建状态，所以 shutdown 后不要再访问。每个会话持有一份 `PollGuard`、一份 `RetryGuard` 与一份 `DiagnosticBuffer`。

## 2. 轮询熔断与自动唤醒

模型用同步工具“原地等待”会阻塞当前回合，且让异步唤醒无法送达。治理分三层：

1. **提示词层**：`applyPromptSection` 把策略写入 `systemPromptOptions.sections`（保持前缀缓存），`forceSystemPrompt` 开启时退化为 `<section>` XML 包裹并幂等替换。策略文本只描述“不要 sleep 轮询，确认已布防唤醒后直接结束回合”。
2. **硬拦截层**（`shell-guard`，规则 `sync-sleep`）：立即返回任务 ID 的托管后台命令豁免同步等待检查。同步 `sleep`/`Start-Sleep`/`timeout /t` 单次或累计 >= 30s、纯等待 >= 15s、带 `sleep >= 5s` 的循环一律拦截；仅在 `shell_task` 处于激活状态时才追加“改用 shell_task”的提示（`capabilities.ts` 探测），不在提示里推荐不存在的工具。
3. **熔断层**（`PollGuard`，键为 `(工具, 目标)`）：

| 事件 | 判定 |
|---|---|
| 指纹（状态/输出字节/轮次/分页偏移/未读数）**完全不变** | 第 2 次 `warn`，第 3 次 `break` |
| 指纹任何变化、写入/stdin/发送、成功 `write`/`edit`、新用户输入 | 重置计数 |
| 扩展 follow-up（自动唤醒回合） | **不重置**，账本跨回合延续 |
| 同一回合纯短 `sleep` 累计 >= 30s（跨工具调用） | `break` |
| `mini-subagent-*-probe` 合成调用 | 不计数、不重置 |

指纹经键序规范化后比较，键序不同不会被误判为“有进展”。

**熔断时的唤醒规则（关键）**：只有当该任务的唤醒**已确认布防**时，熔断消息才建议“结束本轮等待自动唤醒”；否则只提示“有进展后再查”，避免模型结束回合后永远等不到唤醒而死锁。熔断返回统一标记 `isError: true`，避免模型把被截断的轮询当成正常数据。

| 工具 | 布防方式 | 返回 |
|---|---|---|
| `shell_task status/output/wait` | 第 3 次无变化时先 `armNotify(taskId)`，任务仍在运行且非取消即 `wake_armed: true` | `wake_armed` 布尔 + `[shell-guard:poll-break]` |
| `agent_status`（含不传 `wait_ms` 的查询；`include_log` 首次开启或 `result_offset` 翻页视为新读取，非活跃子 Agent 不计） | `notify_on_exit` 默认开启即为已布防 | `poll_warn` / `poll_break`（`isError: true`） |
| `bot_manage status` / `bot_inbox` / `bot_send wait_ms` | 协调者 watcher 或 worker 定时器在跑即为已布防 | `[pi-bot:poll-break]`，`wake_armed` |

**`wait()` 消费语义**：`shell_task wait` 挂起期间任务退出，终止状态由 `wait` 结果当场带回，**不再**额外投递 `triggerTurn` 的 followUp（否则会多触发一轮）；无 `wait` 挂起时恰好投递一次；`kill` 不投递。

## 2.1 同类命令连续失败熔断（RetryGuard）

模型对同一条失败命令“原样重跑”会烧掉整回合预算。治理把“失败是否在变化”变成可判定的事实，与领域、语言、工具链无关：

- **命令键** `normalizeCommandKey(shell, command)`：`<shell>:<去首尾空白、折叠引号外连续空白的命令>`（单/双引号内的空白原样保留，双引号内的 `\"` 不结束引号），PowerShell 与 Bash 分开记账。
- **错误签名** `extractErrorSignature(text)`：取结果文本中第一条像错误的行（error/exception/fatal/failed/timed out/ENOENT/EACCES/cannot/unknown/missing/not found/panic/abort…，忽略大小写），否则取第一行；把时间戳、时钟、时长、PID、十六进制地址、`file:line[:col]`、`line N`、**目录前缀**（保留文件名，临时目录差异不再制造“新错误”）替换为占位符，再经 `redact()` 脱敏并截到 160 字符。同一根因跨次运行得到同一签名。
- **`RetryGuard`**（`recordFailure / check / recordSuccess / reset`，最多跟踪 64 条命令，按最久未失败淘汰）：

| 事件 | 判定 |
|---|---|
| 同键 + 同签名连续失败 | 普通失败第 3 次后熔断；**慢失败**（单次 > 30 s 或结果含 timed out/timeout）第 2 次后熔断 |
| 同键但签名变化（换了错误）| 计数重置为 1，视为有进展 |
| 同键成功（`isError: false`）| 清除该键 |
| 用户输入、成功 `write`/`edit`（非探针） | 整本账重置——TDD 红→绿永远不会误触 |
| 扩展 follow-up（自动唤醒回合） | **不重置**，账本跨回合延续 |
| `mini-subagent-*-probe` 合成调用 | 不检查、不计数 |

**接线**（`shell-guard/guard-only.ts`，与 `sync-sleep` 同层）：`tool_call` 对 Shell 命令先查 `check(commandKey)`，命中即返回 `[shell-guard:retry-break] 同一命令已连续失败 N 次（阈值 T），错误签名: …。停止盲目重试：先分析根因并修改代码或方案，或向用户汇报外部环境/配置阻塞。`；`confirm` 模式弹 `Shell Guard: 检测到同类命令连续失败`，用户放行则照常执行并继续记账；`mode: "off"` 不拦截但仍记账，切回时账本是热的。放行的调用登记到有界 in-flight 表（64 条），`tool_result` 按原命令键回填失败/成功与耗时；`session_shutdown` 清表。被拦截的调用没有执行，所以签名不会变化——只有真实进展（改代码、改命令、用户介入）才能解除。

诊断走统一 `diagnostics.record("shell-guard", "retry-break", …)`，`/shell-guard` 底部计数可见。

## 3. 物理工作树写作用域与无锁探测

- **判定单位是物理工作树**（`resolveWorktreeRoot`：最近的含 `.git` 文件或目录的祖先），而不是 `git rev-parse --git-common-dir`。同一仓库的两个 linked worktree 可各自跑 `edit+none`，互不阻塞。
- `workScopesOverlap(a, b)`：任一方包含另一方（父子目录），或二者落在同一物理工作树根下，即视为冲突。路径先经 `realpathSync.native` 规范化（处理 junction 与 Windows 8.3 短名），Windows 下比较不区分大小写。
- `mini-subagent` 的 `edit+none` 槽位（上限 1）在同一进程内由 `manager` 精确计数；对 `pi-bot` 的编辑 Bot 则通过 `readActivePiBotEditScopes()` 做**无锁只读探测**：读 `PI_BOT_ROOT/teams/*/team.json`，取 `mode=edit && isolation=none && status ∈ {starting, live, cleanup_pending}` 的 Bot，排除自身 `HC_TERMINAL_ID`，损坏或缺失的文件跳过不阻塞其他团队。冲突错误会写明 `team/bot (cwd …)`，并建议 `isolation: "worktree"`、换 cwd，或 `/bot stop <bot>` 释放。
- `pi-bot startBot` 对 `edit` 模式拒绝以 `agentDir`（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）、`PI_BOT_ROOT` 及 worktree 基目录为 cwd，且父子目录与嵌套仓库同样按重叠判定。

**边界（明确不保证的事）**：探测是**建议性快照**，不获取邮箱锁、不重试并发替换；两个进程同一瞬间启动仍可能同时通过检查。它把“大概率撞车”降为“极小概率撞车”，不是绝对互斥。

## 4. 只读默认拒绝白名单

`evaluateReadonlyTool(toolName, input, extraAllowedTools)` 取代旧的“已知危险工具黑名单”——**未知的即拒绝**：

| 类别 | 判定 |
|---|---|
| `read` / `grep` / `find` / `ls`，`agent_status` | 允许 |
| `edit` / `write` / `bash` / `powershell` / `agent_spawn` / `agent_send` / `agent_close` / `shell_task` / `codemode`（`KNOWN_MUTATING_TOOLS`） | 拒绝，即使在 `extraAllowedTools` 中也拒绝 |
| `bot_manage`：仅 `status`、`start` 且 `mode=readonly` 且无 `can_spawn` | 允许 |
| `bot_task`：`list` / `get` / `create` / `update` | 允许（Manager 仍按实时身份、团队与任务归属二次校验） |
| `bot_inbox` | 允许 |
| `bot_send`：发给单个成员且无 `wait_ms` | 允许；广播或带等待拒绝 |
| `fffind` / `ffgrep` | 仅当来源经校验（`sourceInfo` 为用户域 `npm:@ff-labs/pi-fff` 且路径位于 agentDir）或在 `extraAllowedTools` 中 |
| 其余一切（含未知 MCP 工具） | 拒绝 |

**身份门控优先于白名单**（`pi-bot` `tool_call` 钩子）：

- 身份**未确认**（`discoverIdentity()` 失败，或 Worker 的实时终端与团队记录不匹配，即 `verified: false`）且处于 herdr 环境时：只放行 `read`/`grep`/`find`/`ls`，其余一律 `[pi-bot:identity_unverified]` 拦截。Worker 身份校验要求团队活跃、`core_id`/`terminal_id`/`instance_id` 匹配、`mode` 合法且 `status=live`。
- 已确认的 `readonly` Worker：按上表，`[pi-bot:readonly]`。
- `edit` Worker 与协调者不受此钩子约束；herdr 之外（无 `HC_TERMINAL_ID`）的普通会话亦不受约束，`bot_*` 工具在执行期以 `gate_failed` 失败关闭。

`pi-bot` 的 4 个 `bot_*` 工具把 `PiBotError`（以 `.name/.code` 鸭子类型识别，跨模块副本亦兼容）统一格式化为 `isError` 结果：`ok=false`、`code`、脱敏 `message`、精简 `details`（剔除 command/argv/env/token 等键，最多 8 个标量）。

## 5. 诊断格式与已知限制

- 行内格式固定为 `[<扩展>:<规则>] <消息>`，例如 `[shell-guard:sync-sleep] …`、`[mini-subagent:edit_conflict] …`、`[pi-bot:poll-break] …`。`tool_call` 的 `block.reason`、`/shell-guard`、`/agents`、`/bot status` 共用同一格式；`[shell-guard:<rule>]` 正则保持兼容。
- 消息经 `redact()`：删除 `command:`/`cmd:`/`argv:`/`env:` 之后的**整个命令块**（本行余下内容 + 缩进续行、`\\`/`|`/`&&`/`||` 续行、引号未闭合的后续行；之后的普通文本保留），先遮蔽独立 `Bearer|Basic <token>` 再遮蔽 `Authorization: Bearer <token>`（scheme 保留、token 必不残留）与 token/key/secret/password/API_KEY 赋值（引号成对保留）及 `sk-`/`ghp_` 前缀，折叠空白，默认 360 字节封顶加 `…`。
- `DiagnosticBuffer` 每会话一个，30 条环形缓冲，计数在旧条目轮换后仍保留；`/shell-guard` 与 `/agents` 底部显示 `本会话阻断/熔断 N 次，最近一次 …`。probe 合成调用不计入。

**已知限制**

1. 跨进程编辑作用域探测为无锁建议性快照（见第 3 节），不提供绝对互斥。
2. `PollGuard`、`RetryGuard` 与 `DiagnosticBuffer` 为进程内存态：Pi 重启即清零；按 `sessionId` 隔离，同一会话 fork 出的会话视为新会话。
3. 错误签名是启发式的：只看第一条像错误的行，目录前缀与文件名之外的上下文（如具体数值）保留在签名里；两条根因不同但首行相同的失败会被视为同类（此时应改命令或改代码，而不是原样重跑）。`redact()` 会把 `ENOENT: no such file` 这类“全大写 token + 冒号”整体遮蔽为 `[redacted]`，签名仍稳定，只是可读性下降。
4. 熔断指纹基于扩展自己构造的状态形状；状态里新增字段会被视为进展（设计上宁可少熔断也不误伤）。
5. `pi-bot waitForReply` 在不支持 `fs.watch` 的文件系统上退化为 250ms 轮询（定时器已 `unref`，不会拖住宿主进程）。
6. 身份未确认时的放行集合只有 4 个核心只读工具，`fffind`/`ffgrep` 也会被拦，直到下一次 `session_start` 重新确认身份。
7. `pi-bot` 已挂载到本机 `~/.pi/agent/settings.json`；跨扩展治理（写作用域探测、轮询熔断、诊断汇总）在真实多 Bot 会话下的表现仍待日常观察，当前以离线测试为准。
8. `redact()` 只识别 ENV 风格（全大写）的变量名与显式关键字，普通 `key: value` 文本不遮蔽；这意味着形如 `password hunter2`（无 `=`/`:`）的明文不会被处理，日志与提示词不应包含此类明文。
