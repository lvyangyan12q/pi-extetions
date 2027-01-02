# `mini-subagent` 架构设计定稿（Agy × Codex 联合评审版）

> 状态：**已实现并通过离线测试（已接入本机 Pi，替代 `pi-subagents`）**  
> 源码位置：[extensions/mini-subagent/](../extensions/mini-subagent/)  
> 运行基线：Windows、Node.js v24、`@earendil-works/pi-coding-agent@1.11.0`，主工作仓 `E:\work\projects\dcom`。  
> 评审依据：实测本机 Pi v1.11.0 SDK 源码（`sdk.js`、`agent-session.js`、`agent-session-runtime.js`、`resource-loader.js`、`tools/bash.js`）、`shell-guard`、`cc-safety-net@2.11.1` 及 `dcom` 仓库实际 Git 配置与路径长度。

---

## 1. 架构定位与核心决策

用约 **500–700 行纯 TypeScript** 替代 10.2 MB 的 `pi-subagents@0.91.0`，采用 **Pi 原生进程内 `createAgentSession()`**，将子 Agent 还原为对标 **Claude Code / Codex** 的极简异步原语，同时把 `git worktree` 隔离干净地收进现有 4 个工具中（不新增第 5 个工具）。

| 对比维度 | `pi-subagents@0.91.0`（现状） | `mini-subagent`（本定稿方案） |
|---|---|---|
| 工具与命令 | 23 个工具（~14 KB Schema）+ 19 个命令 | **4 个工具（< 2 KB Schema）+ 1 个 `/agents` 命令** |
| 热路径钩子 | 21 类事件、40 个监听器 | **0 个热路径钩子**（仅订阅父会话生命周期清理） |
| 启动与进程模型 | 每子代理新启 Node + `pi --mode rpc` 子进程 | **进程内 `createAgentSession()`**（实测隔离加载 116 ms、建会话 7–29 ms） |
| 安全与工具一致性 | 前台 `--no-extensions` 丢护栏，后台才加载 | `readonly` 强制 `cc-safety-net`；`edit` 强制 `shell-guard` + `cc-safety-net` 且用原生前台 `bash` 屏蔽子会话后台任务 |
| 并行写隔离 | 独立 `subagent_worktree` 重编排 | `agent_spawn` 原生支持 `isolation?: "none" \| "worktree"`（不加自动 merge / commit / 独立管理工具） |

### 明确不做（首版反目标）

- **不用 Rust**：瓶颈在 LLM 网络流式 I/O 而非 CPU；同进程复用 Pi SDK 可零重写继承 `models.json`、Magpie 兼容层、thinking 档位、自动压缩策略与安全护栏。
- **不做重编排框架**：不做 `mission`、`lane`、`fleet`、`workflow`、`schedule`、`watchdog`、独立 `wait` 工具、同步 spawn、自动 merge / 自动 commit。
- **禁止递归套娃**：子会话工具表硬排除 `agent_*`，深度锁死为 1。
- **首版不加载 `pi-fff`**：沿用 Pi 原生 `grep`/`find`，避免每个子会话重复建内存索引与管理索引寿命。
  - **2026-12-28 调整**：父会话已启用 `fffind`/`ffgrep` 时，子会话也只加载受信任的 FFF 扩展并在自己的 cwd 建立索引，避免 worktree 复用父索引；保留原生工具回退。父会话未启用 FFF 时行为不变。

---

## 2. 本机 Pi v1.11.0 源码核查与关键修补

以下 6 项均经本机源码实核，直接修正了初版草案中的隐蔽陷阱：

1. **显式绑定扩展与关闭模板展开**：
   - `createAgentSession()` 仅构建 `extensionRunner`，**不会**自动启动扩展生命周期。
   - 子会话必须显式调用 `await session.bindExtensions({ mode: "print", onError })`（省略 `uiContext`，确保 `ctx.hasUI === false`），并且同时校验 `loader.getExtensions().errors` 与绑定期间的 `onError`（`await` 正常返回不足以证明钩子就绪）。
   - 调用 `session.prompt(text, { expandPromptTemplates: false })`，防止任务文本以 `/` 开头时误触发斜杠命令。
2. **完整宿主关闭链路（`dispose()` 不发 `session_shutdown`）**：
   - `session.dispose()` 只取消与解绑监听，**不会**触发扩展的 `session_shutdown`。
   - `mini-subagent` 作为子会话宿主必须统一走幂等清理链：`abort -> await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }) -> dispose()`。
   - 父会话的 `/new`、会话切换、fork、reload 与 `session_shutdown` 均触发同一清理链。
3. **阻断 `shell-guard` 在子会话内开启后台 Bash（不改 `shell-guard`）**：
   - 完整加载 `shell-guard` 会注册带 `background` / `yield_time_ms` / `interactive` 的同名 `bash`，仅在 `tools` 列表排除 `shell_task` 仍能被模型触发后台任务。
   - 子会话只加载 `shell-guard/guard-only.ts`（纯护栏入口：仅注册 `tool_call`/超时钩子，不注册 `bash`/`shell_task` 工具），并以 `tools` 白名单（`readonly`: `read/grep/find/ls`；`edit`: 追加 `edit/write/bash`）配合 `setActiveToolsByName` 锁定工具集，启动后校验无误注册的后台工具或后台参数（否则 fail-closed）。既彻底屏蔽子会话后台能力，又完整保留 `shell-guard` 扫盘/超时护栏与 `cc-safety-net` 危险命令拦截。（早期方案曾设想经 SDK `customTools` 覆盖同名 `bash`，现行实现未采用。）
4. **安全扩展发现与禁触发 npm 安装**：
   - 子会话不得直接复制父 `packages` 或传入 `"npm:cc-safety-net"`（`DefaultResourceLoader` 仍会调用包解析器，可能在 spawn 时触发 npm 安装）。
   - 从父会话已加载命令 `pi.getCommands()` 读取 `sourceInfo.path` 并校验身份与来源：`shell-guard` 仅接受同仓预期入口或受信任用户显式配置路径；`cc-safety-net` 校验包名与 `package.json` 的 `pi.extensions` 声明（本机 2.11.1 指向 `dist/pi/index.js`），取 `realpath` 去重后仅把本地文件路径传入子 `DefaultResourceLoader({ noExtensions: true, additionalExtensionPaths })`。
   - 项目目录与模型入参均无权指定扩展路径；来源缺失、含糊、不可信或加载报错直接 **fail-closed 拒绝启动**。
   - `readonly` 加载 `cc-safety-net`（无 Shell 工具，可省 `shell-guard`）；`edit` 必须 `shell-guard` + `cc-safety-net` 双护栏就绪（且需确认 `shell-guard` 未处于 `off` 策略）。
5. **同进程隔离边界**：
   - 每个子会话独立 `DefaultResourceLoader`、`SettingsManager.inMemory(...)`（白名单复制父 `shellPath`、`compaction.modelOverrides`、`retry`、`httpIdleTimeoutMs`）、`AgentSession`、`SessionManager.inMemory(childCwd)`（**必须显式传 `childCwd`**，否则默认落到 `process.cwd()`），以及独立 `ModelRuntime` 并由管理器回收。
   - 禁止通过修改 `process.chdir()` 或 `process.env` 切换子会话环境；子会话禁止调用 `reload()`（会重置进程级 provider 注册表）。
6. **`agent_send` 去掉 `deliver_as`，避免 SDK 队列竞态**：
   - Pi 的 `followUp()` / `steer()` 对 idle 会话不会启动运行，且 `steer` 无法抢占正在执行的工具。
   - 首版彻底简化：`completed` 状态直接调 `prompt()`；`running` 状态由 `mini-subagent` 自身维护有界排队（每子 Agent 上限如 4 条），当前轮真正结算后再以 `prompt()` 交付；`failed`、`timed_out`、`closing`、`closed` 明确拒绝并提示重新 `agent_spawn`。

---

## 3. 状态机、并发槽与生命周期

```mermaid
stateDiagram-v2
    [*] --> starting: 同步参数校验 + 立即占并发槽 -> 立即返回 starting
    starting --> running: 异步建树(如worktree) + 加载/绑定子会话 + prompt() 启动
    starting --> closing: 启动中收到 agent_close / 父 shutdown
    starting --> failed: 异步初始化或建树失败 (自动回滚worktree, 释放并发槽, 可查失败原因)
    running --> completed: prompt正常结束 & 最终stopReason有效
    running --> failed: 异常 / 非正常stopReason (销毁会话) / 超时
    running --> failed: 超max_turns (管理器自发 abort, 会话保留 resumable, 立即释放槽)
    running --> timed_out: 触发软超时 timeout_seconds
    running --> closing: agent_close / 父 shutdown
    completed --> running: agent_send 追发指令 (复用内存会话)
    failed --> running: agent_send 原地续跑 (仅 resumable, 复用会话/worktree, 轮次预算清零)
    failed --> closed: agent_close / 历史淘汰 / 父 shutdown (销毁保留的会话)
    running --> running: agent_send 进入有界排队 和/或 实时调高 max_turns (不中断) -> 本轮结算后 prompt()
    closing --> closed: abort -> session_shutdown -> dispose -> worktree处理完成 -> 释放槽
    completed --> closed: agent_close 或历史淘汰 (释放会话, 按规则保留/删worktree)
    failed --> closed: agent_close 或历史淘汰
    timed_out --> closed: agent_close 或历史淘汰
```

### 并发与占槽硬规则

- **全异步启动与先占槽**：`agent_spawn` 仅做快速同步参数/配额/路径预检并占槽，随后**立即返回 `{ agent_id, status: "starting" }`**；耗时操作（`git worktree add`、`DefaultResourceLoader` 加载、`createAgentSession`、`bindExtensions`、`prompt()`）全部在后台异步推进（`starting -> running`），连 3–5 秒大仓建树也不阻塞父会话响应。若异步初始化失败，自动回滚半成品 worktree 与资源、释放并发槽、记录 `status: "failed"` 及具体 `error`（并按 `notify_on_exit` 通知父会话）。
- **占槽态**：`starting`、`running`、`closing` 三态均占用并发槽；进入终态 `completed` / `failed` / `timed_out` / `closed` 后立即释放并发槽。
- **并发配额**：
  - 全局活跃上限：**≤ 4** 个；
  - `edit` + `isolation: "none"`（原地编辑）：同一**物理工作树**（最近的含 `.git` 文件或目录的祖先；同一仓库的两个 linked worktree 视为独立）或重叠目录内 **≤ 1** 个（同时提醒父会话避开其修改文件）；不同工作树/互不重叠目录可并行（各自传入独立 `cwd` 并共享全局 ≤ 4 上限）；同工作树并行编辑请改用 `isolation: "worktree"`；spawn、排队投递与完成会话复用前还会经 `_shared/core/repo-scope.ts` 的 `readActivePiBotEditScopes()` 无锁探测活跃的 pi-bot `edit+none` Bot，冲突时返回 `[mini-subagent:edit_conflict]`（含 `team/bot (cwd …)` 与 `/bot stop` 建议）；
  - `edit` + `isolation: "worktree"`：**≤ 2** 个（计入总上限 4）；
  - `readonly` + `isolation: "worktree"`：**直接报错拒绝**（只读无需建树）。
- **取消宽限与 `closing` 态**：`agent_close` 发起 `abort()` 后等待有限宽限期；若子工具或 Windows 子进程超时未退出，状态保持 `closing` 并继续占槽，绝不谎报 `closed`，待后台真正收尾后再转 `closed` 释放槽位。
- **终态判定由管理器统一收口**：不能只看 `agent_settled.aborted === false`；综合 `prompt()` 是否抛错、最终 assistant `stopReason`、本轮 `max_turns` / 超时 / 取消标志定稿。触发 `max_turns` 时在 `turn_end` 回调中异步调度 `abort()`，不在事件回调内同步等待同一轮结束。
- **撞 `max_turns` 保留会话**：当且仅当因管理器自发的 `max_turns` abort 停止（`run.maxTurnsExceeded && run.aborted`，且 `prompt()` 未抛错、未请求关闭）时，`finishRun` **不**调用 `completeTerminalCleanup`，子会话与 worktree 原样保留：`status: "failed"`、`resumable: true`、`error: "max_turns exceeded (N); session preserved — call agent_send to continue (optionally with a higher max_turns) or agent_close to discard"`。`failed` 是终态，并发槽立即释放；之后不续跑也没有泄漏——`agent_close` / `evictHistory()` / `shutdown()` 都经 `performClose → cleanupChild` 干净销毁。其它任何失败（异常、非正常 stopReason、abort 伴随真实异常）仍立即销毁且不可续跑。
- **`max_turns` 实时生效**：`turn_start` 每轮实时读取 `record.maxTurns`，所以 `agent_send({ max_turns })` 在 `running` 态直接改字段即生效，零中断、不重派。校验：整数 `1..100`；`running` 态要求 `max_turns >= record.turns`（不传 `message` 时要求 `> record.turns`，否则提示已跑轮次并拒绝），避免无意把上限压到已跑完轮次以下。

---

## 4. `git worktree` 隔离契约（Windows / `dcom` 专项校准）

经实查 `E:\work\projects\dcom` 现状：**HEAD 最长相对路径达 345 字符**、无 symlink/gitlink、`core.symlinks=false`、`core.longpaths=true`、已开启 `core.fsmonitor=true` 与 `extensions.worktreeConfig=true`。据此敲定以下 10 条硬规则：

1. **短路径仓外根（P0）**：
   - 不放在冗长的 `%TEMP%\pi-mini-subagent-wt\<hash>\<id>`（实测会拼出 433 字符路径，易触发 Java/Maven 工具长路径故障）。
   - 默认优先使用同盘符极短仓外目录，如 `<drive>:\.pi-wt\<6位短id>`（例：`E:\.pi-wt\a1b2c3`，前缀仅 16 字符，短于 `E:\work\projects\dcom` 本身；若盘根无权限则回退用户可配置的短环境变量 `PI_MINI_SUBAGENT_WT_DIR`，仍过长则拒绝建树），建树失败完整回滚。
2. **先钉死 `baseHead` 再建树**：
   - 先执行 `git rev-parse --verify HEAD` 记录 `baseHead`，再执行 `git -c core.fsmonitor=false worktree add --detach <wtRoot> <baseHead>`，防止并发期间主仓 `HEAD` 漂移。
   - 工具描述与返回值明确标注：**基于 `baseHead` 切出，不含主工作区未提交改动**。
3. **关闭临时树 `fsmonitor`（防 Windows 锁目录）**：
   - 建树命令自身即带 `-c core.fsmonitor=false`，防止首次 checkout 启动 `fsmonitor-daemon`；建树完成后立即执行 `git -C <wtRoot> config --worktree core.fsmonitor false`（前提已验证主仓开启 `extensions.worktreeConfig`）。
4. **子目录 `cwd` 精确映射**：
   - 通过 `git rev-parse --show-toplevel` 定位仓根，将请求的 `cwd` 相对路径映射到 `<wtRoot>/<rel>`；若该子目录在 `baseHead` 不存在，直接报错失败，**禁止静默回退到主仓**。
5. **拒绝子模块与越界链接**：
   - 首版检测仓库含子模块（`.gitmodules` 或 `gitlink`）直接拒绝 `worktree` 模式；校验 junction / `realpath` 越界与 Windows 盘符大小写差异。
6. **自动清理的 P0 安全门槛**：
   - 仅当同时满足全部条件时，才允许在 `close` / 淘汰 / `shutdown` 自动执行 `git worktree remove`：
     - 处于 detached 状态（未附着分支）且 `HEAD === baseHead`；
     - `git status --porcelain=v1 --ignored=matching` 完全为空（同时覆盖未跟踪文件与被忽略的构建产物）；
     - 无进行中的 Git 操作（无 `MERGE_HEAD` / `REBASE_HEAD` / `CHERRY_PICK_HEAD` 等）且 worktree 未被 lock。
   - **任何不确定状态一律保留**，不自动删除。
7. **显式强删保护（`agent_close`）**：
   - `remove_worktree: true` **仅允许指定单个 `agent_id`**，禁止对 `agent_id: "all"` 强删。
   - 执行前核验目标路径同时匹配 `git worktree list --porcelain` 注册项与本次会话创建的记录；**禁止 `rm -rf` 递归删除兜底、禁止执行全仓 `git worktree prune`**。
8. **清理顺序与 Windows 锁柄重试**：
   - 严格按 `abort -> emit session_shutdown -> dispose -> 短等待句柄释放 -> git worktree remove` 执行；遇 Windows 文件锁进行有限次重试，仍失败则保留记录与路径并返回明确 `worktree_cleanup_error`，允许后续再次调用 `agent_close`。
9. **成果可发现性**：
   - 有未提交改动、未跟踪文件或新增提交的 worktree 默认保留；`agent_status` / `agent_close` 返回 `{ worktree_path, base_head, head, dirty, diff_stat, untracked_files }`（其中 `diff_stat` 覆盖相对 `baseHead` 的已提交 + 未提交差异）。
   - 即使父会话退出后内存记录清空，用户仍可通过 `git worktree list` 找回全部保留成果。
10. **明确隔离边界**：
    - `git worktree` 共享底层 `.git` 对象库、refs 与部分配置，且子会话 `bash` 仍可访问主仓绝对路径；它在架构上提供**工作目录隔离**，不承担 OS 级安全沙箱职责。

---

## 5. 工具与命令契约定稿（4 工具 + 1 命令）

### 5.1 四个模型工具

1. **`agent_spawn`**
   ```ts
   {
     role: string,
     prompt: string,
     mode?: "readonly" | "edit",             // 默认 "readonly"
     isolation?: "none" | "worktree",        // 默认 "none"；仅 mode="edit" 允许 "worktree"
     cwd?: string,                           // 默认父会话 ctx.cwd
     model?: string,                         // 可选 "provider/modelId"（按首个 "/" 拆分，保留 modelId 内 "/"）
     thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
     max_turns?: number,                     // 默认 60，硬上限 100（按 turn_end 计数，非 HTTP/token 硬上限）
     timeout_seconds?: number,               // 默认 300，硬上限 900
     notify_on_exit?: boolean                // 默认 true
   }
   ```
   - **模型解析规则**：`spawn` 时快照父会话当前模型和有效 thinking；允许按次覆盖；若换了模型但未传 `thinking`，采用目标模型的 Pi 配置与 SDK 默认值；在子 registry 中严格解析，模型不存在或缺少认证直接报错，**禁止静默降级**；返回值包含实际生效的 `model`、`thinking`、以及 `worktree_path`/`base_head`（若启用）。
   - **只读与编辑工具表**：
     - `readonly`：`["read", "grep", "find", "ls"]`（有受信任 FFF 时另加 `fffind`、`ffgrep`；`git status`/`git diff` 由父会话提供或显式交给 `edit`）。
     - `edit`：`["read", "edit", "write", "bash", "grep", "find", "ls"]`（`bash` 为 SDK 原生前台覆盖版；有受信任 FFF 时另加 `fffind`、`ffgrep`）。

2. **`agent_status`**
   ```ts
   {
     agent_id?: string,      // 省略则列出全部子 Agent 概览
     wait_ms?: number,       // 可选 0–30000 ms，仅单 ID 生效；按调用时的当前运行轮次等待；取消等待不杀子 Agent
     result_offset?: number, // 可选 UTF-8 字节偏移（默认 0），用于对超过 4 KB 的最终结果纯内存分页续读
     include_log?: boolean   // 默认 false；true 时返回最近步骤轨迹（UTF-8 限长 ≤ 3 KB）
   }
   ```
   - **上下文水位可观测**：返回 `context_usage: { tokens, context_window, percent, compactions }`（来自子会话 `session.getContextUsage()` 与 `compaction_end` 统计），便于父会话和 `/agents` 观察子 Agent 上下文消耗与自动压缩次数。
   - **长结果纯内存分页**：子 Agent 完整最终文本缓存在内存上限内（如 ≤ 256 KB UTF-8）；`agent_status` 每次按 UTF-8 字符边界安全切分返回 **≤ 4 KB**，附带 `{ truncated, total_bytes, offset, next_offset }`，父会话可按需用 `result_offset` 续读，`/agents show <id>` 人工可直接看完整文本；**首版不做自动落盘文件与费用估算**，保持零额外磁盘垃圾。
   - **通知与等待去重（按次消费）**：每轮运行持独立 `runToken`，回执携带 `run_token`；父 Agent **按 `agent_id` 读到终态**（`completed`/`failed`/`closed`，无论是否传 `wait_ms`）即视为已消费该轮回执（`status()` 在等待返回时同步标记、并在 worktree 刷新的 `await` 之后再标记一次，保证标记与返回快照一致），`agent_close`（含 `all`、淘汰、`shutdown`）同样把当前轮标记为已消费并把记录静音；同一 `runToken` 的 `followUp` 只投递一次，已消费的不再投递。回执到达时若父 Agent 正在流式输出，按 `${agent_id}:${run_token}` 暂存到 `agent_end` 再按消费状态决定投递或丢弃（同一 Agent 两轮回执互不覆盖）（Pi 会把 `agent_end` 处理器里排入的 followUp 作为延续回合执行）；父会话 `shutdown`/切换后停止一切投递。精简回执仅含 `agent_id`、`role`、`status`、`run_token` 与提示用 `agent_status` 查看详情。
   - **轮询熔断**：`agent_status`（无论是否带 `wait_ms`）对同一运行中 `agent_id` 连续无进展（状态/输出字节/轮次均未变）第 2 次返回 `poll_warn`、第 3 次返回 `poll_break` 并跳过等待（`isError: true`）；已完成子 Agent 的 `result_offset` 分页不计入，`include_log` 首次开启或翻页视为新读取。熔断消息按真实布防状态措辞：未静音时建议结束回合等待自动唤醒；若父 Agent 显式传过 `notify_on_exit: false`（`mutedExplicitly`），熔断照常触发（`isError: true`）但**不会**把 `notifyOnExit` 改回 `true`，文案如实提示“已静音，停止紧轮询或用 `agent_send notify_on_exit: true` 恢复”。显式 `notify_on_exit: true` 或新一轮默认布防都会清除 `mutedExplicitly`。规则与重置条件见 [governance-design.md](governance-design.md) 第 2 节。

3. **`agent_send`**
   ```ts
   {
     agent_id: string,
     message?: string,        // 三者至少提供一个；completed 态必须提供
     max_turns?: number,      // 整数 1..100
     notify_on_exit?: boolean // running 态：实时静音/重新布防当前轮；其他态：新一轮的布防标志
   }
   ```
   - `running`：只传 `notify_on_exit: false` = **实时静音**当前轮（不中断、不入队、立即生效，返回 `spawnView` 可见 `notify_on_exit: false`，并记 `mutedExplicitly`；`true` 重新布防）；只传 `max_turns` = 实时调高上限（不中断、不入队）；**先校验后提交**：若本轮已因 `max_turns` 进入暂停流程（`maxTurnsExceeded`/`aborted`），拒绝实时提额与入队并提示“等待 `failed (resumable)` 后 `agent_send` 原地续跑”；`max_turns` 范围与 `> turns`、队列上限（max 4）全部通过后才一次性修改 `notifyOnExit`/`mutedExplicitly`/`maxTurns`/`queue`，被拒调用零副作用；同时传 `message` 则照常入有界队列（max 4，该条消息沿用本次 `notify_on_exit`）；`completed`：必须传 `message`（仅 `notify_on_exit` 被拒），直接在同一会话上启动新一轮 `prompt()`，可选 `max_turns` 更新下一轮预算。
   - `failed && resumable`（撞 `max_turns` 暂停）：先做 `slotConflict` 检查，可选更新 `max_turns`，`message` 可省略（默认 `"Continue and complete the remaining work."`），清除 `resumable` 后 `startRun` 复用原 `record.child` 会话与 worktree，`turns` 清零重算一轮新预算。其余状态明确拒绝。

4. **`agent_close`**
   ```ts
   {
     agent_id: string,          // 单 ID 或 "all"
     remove_worktree?: boolean  // 默认 false；设为 true 时仅允许单 ID，禁止配合 "all"
   }
   ```
   - 取消运行不发完成通知，且关闭即消费当前轮回执并静音记录（即使回执已在途中也不会唤醒父 Agent）；仅在收尾完成后释放槽位；历史淘汰（保留最近 12 条已收尾记录）仅淘汰 `closed`/已收尾条目，绝不淘汰 `starting`/`running`/`closing`。

### 5.2 人工命令 `/agents`

- `/agents` / `/agents list`：展示所有子 Agent 状态、模式、隔离路径、轮次、上下文水位（tokens/%/压缩次数）与耗时。
- `/agents view [id]`（别名 `watch`）：打开全屏实时查看器（见 5.3）；无子 Agent 时提示 `No subagents`，宿主无 `ctx.ui.custom` 时降级为 `/agents show <id>`。
- `/agents show <id>`：展示完整结果摘要、步骤轨迹及 worktree `diff_stat`。
- `/agents send <id> <text>`：人工追加指令。
- `/agents close <id> [--remove-worktree]` / `/agents close-all`：手动中止与清理。
- 状态栏：有 `starting`/`running`/`closing` 时显示 `⏳ N agents`，归零清空。

### 5.3 实时进度 Widget 与 `/agents view` 查看器

目标：在不新增模型工具、不新增外部依赖、不起轮询定时器的前提下，让人一眼看到每个子 Agent 正在做什么，并一键进入完整对话。仅用 Pi `ExtensionUIContext` 的 `setWidget`（编辑器上方常驻）与 `custom({ overlay: true })`（纯 `Component` 协议：`render(width)` / `handleInput` / `invalidate`）。

**数据面（`manager.ts`，全部为同步、无 I/O）**

| 成员 | 作用 |
|---|---|
| `record.currentActivity` | 一行活动状态：`thinking`（`turn_start` / `thinking_delta`）、`writing`（`text_delta`）、`idle`（`turn_end` / `tool_execution_end`）、`tool><name> <脱敏参数摘要>`（`tool_execution_start`）；结束时清空 |
| `summarizeToolArgs()` | 工具参数摘要 ≤ 60 字符：优先 `path/file_path/pattern/command/query/prompt/role/agent_id/text`；Shell 命令只保留程序名（`$ git …`），其余一律经 `redact()` |
| `buildTranscript()` / `record.archivedTranscript` | 从 `child.session.state.messages` 抽取可读条目（`user` / `assistant` / `tool_call` / `tool_result`，每条单行、脱敏、≤ 600 字符，只保留最近 40 条）；`cleanupChild` 销毁会话前冻结，`/agents view` 在会话消失后仍可读 |
| `subscribe(listener)` / `snapshot()` / `inspectTranscript(id)` | UI 订阅与只读快照：`snapshot()` 活跃优先、新建优先；`inspectTranscript` 返回视图 + 实时/冻结条目 + `log` + `diff_stat` |
| `changed(record)` | 所有“可见状态变化”统一入口：唤醒 `wait` 等待者 + 通知订阅者（`spawn`、`turn_*`、`message_update`、`tool_execution_*`、完成/关闭/调限） |

`detachCallbacks()`（`session_start` / `session_shutdown`）与 `shutdown()` 都会清空订阅者；UI 监听器抛错不影响管理器。

**展示面（`viewer.ts`）**

- **Widget**：`renderAgentWidget(agents, width)` 只列 `starting/running/closing` 与 `resumable` 的记录，最多 4 行 + 1 行提示 `/agents view [id]`（超出显示 `+N more`）；全部结束返回 `undefined` → `setWidget("mini-subagent", undefined)` 由 Pi 清空。行格式 `● <id> [<status> <turns>/<max_turns>t <elapsed>s] <role> · <activity>`（`◌` 表示可续跑）。
- **覆盖层**：`createAgentsViewerComponent(manager, { focusId, tui, colorize, done })`：顶部数字 Tab 栏（选中项永远可见，窄宽度自动前缀 `…`）、元信息行（id/角色/模式/状态/轮次/耗时/上下文 tokens/%/worktree/活动/`resumable`）、可选 `error:` 行、滚动正文（`↑↓`/`jk` 行滚、`PgUp/PgDn` 翻页、`g` 顶、`G` 底；贴底时自动跟随，手动上滚后停止跟随）、底部快捷键提示；`k` 进入行内 `Close <id>? (y/n)`，确认**绑定当时选中的 `agent_id`**（`confirmCloseId`）：确认期间若该 Agent 被淘汰/消失，确认立即自动取消，`y` 只关闭绑定的那个 id，绝不误关新首项；`error:` 行渲染前经 `redact()`，密钥不上屏；`Esc`/`q` 关闭并回调 `done({ agent_id })`。
- **重绘与节流**：Widget 侧由管理器事件触发 `scheduleWidgetRefresh()`（80 ms 内多次事件合并为一次 `requestRender`，定时器 `unref`，`session_start/shutdown` 清理）；覆盖层侧首个事件立即重绘、窗口内事件合并为一次尾随重绘；Widget 自身在 `render` 时才读快照，不缓存旧状态。
- **宽度与脱敏**：所有行先经 `stripControlSequences` + 单行化，再 `clipDisplayWidth` 裁到当前宽度（CJK/emoji 安全），着色只包整行；工具参数、对话文本、`error` 均经 `redact()`，Shell 命令只露程序名。宽度原语统一来自 `_shared/core/display.ts`（与 `pi-bot/dashboard.ts` 同源）。
- **释放**：`dispose()` 退订管理器、清节流定时器、清缓存；`session_start`/`session_shutdown` 同时清 Widget 与状态栏。

---

## 6. 仓库布局与离线验收矩阵

目录：`F:\ai-project\my-pi-extentions\extensions\mini-subagent\`（零新增外部 npm 依赖，接入根 `npm test`）：

```text
F:\ai-project\my-pi-extentions\extensions\mini-subagent\
├── index.ts                 # 4 工具、/agents（list/view/watch/show/send/close）、状态栏、进度 Widget、父会话清理钩子、扩展发现
├── manager.ts               # 状态机、并发槽、有界排队、max_turns/超时、通知去重、历史淘汰、currentActivity/archivedTranscript/subscribe/inspectTranscript
├── viewer.ts                # 进度 Widget 渲染 + /agents view 覆盖层 Component（纯渲染/输入，节流重绘）
├── runtime.ts               # 隔离 loader/settings/ModelRuntime、createAgentSession、bindExtensions、原生 bash 覆盖
├── worktree.ts              # 短路径建树、baseHead 固定、fsmonitor 关闭、子目录映射、安全清理与 diff_stat
└── __tests__\
    ├── index.test.ts        # 4 工具与 /agents 注册、状态栏清理、参数同步校验、进度 Widget 生命周期与 /agents view 降级、回执按 agent:run_token 暂存到 agent_end 并按消费/关闭/静音过滤、显式静音下熔断如实措辞
    ├── viewer.test.ts       # 参数摘要/转写脱敏、活动跟踪与订阅、转写冻结、Widget 显隐/CJK、覆盖层切页/滚动/节流/关闭确认绑定 id 与淘汰自动取消/error 脱敏/释放
    ├── manager.test.ts      # 状态机、先占槽、starting/closing、max_turns 实时调限与撞限保留会话原地续跑、超时、等待与通知去重、运行中静音/重新布防与终态按次消费、显式静音不被熔断撤销、status 消费标记与 await 顺序、send 先校验后提交、排队追发、并发淘汰
    ├── runtime.test.ts      # 真实 Pi SDK 离线集成：工具白名单、禁套娃、原生 bash 覆写验证、shell-guard/cc-safety-net 拦截、Windows 前台 Bash 取消与流式取消、父 session 切换清理、真实 AgentSession 撞 max_turns abort 后原地续跑（本地 OpenAI 兼容桩）
    ├── worktree.test.ts     # 临时 git 仓：--detach baseHead、子目录映射、子模块拒绝、ignored/dirty/新提交保留、remove_worktree 校验、fsmonitor 关闭、短路径策略
    └── test-utils.ts        # 离线测试桩与夹具
```

### 切换节奏（已完成）

1. ~~先按上述方案完成实现与全套离线测试~~（已完成：`npm test` 59/59 离线测试通过，覆盖状态机、SDK 运行时隔离与 worktree 边界）。
2. ~~接入本机 Pi 验证加载与护栏~~（已完成：已在 `~/.pi/agent/settings.json` 逐条注册 `extensions/shell-guard/index.ts` 与 `extensions/mini-subagent/index.ts`，Pi v1.12.0 加载 0 报错）。
3. ~~禁用/卸载 `npm:pi-subagents` 并同步文档~~（已完成：已卸载 `npm:pi-subagents` 并清理残留目录，状态已同步至 [maintenance-log.md](maintenance-log.md) 和 [README.md](../README.md)）。

## 2027-01-02 审计修订

运行过的子会话等待 SDK abort 完成才释放写槽和清理工作树。关闭宽限期结束后仍未退出的会话保持 closing，shutdown 也会等待。FFF 绑定失败时，回退前先通知旧会话 session_shutdown 并释放会话，保留共用模型运行时。状态错误、日志和差异摘要在输出前脱敏。

与 pi-bot 共用的工作树在创建时记录目录身份（设备、文件编号、创建时间）。自动和显式清理在删除前复核身份并拒绝重定向路径。旧记录只能从清理开始时核验目录。自动清理还要求 Git 明确确认 detached。再次普通关闭会重试安全清理，强制删除仍需当次显式指定。
