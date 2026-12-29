# `shell-guard` 设计文档（历史方案存档）

> **归档说明**：本文为 `extensions/shell-guard/` 在 2026-12-25 阶段的原始对齐设计稿。该扩展已于 2026-12-25 完成 Phase 1/2 落地并迁入 `F:\ai-project\my-pi-extentions\extensions\shell-guard\`，并于 2026-12-26 完成彻底去耦合（移除对 `pi-lens`、`context-mode`、`cc-safety-net`、`pi-fff` 的引用与依赖，聚焦纯粹 Shell 边界、超时与后台任务，39/39 单测通过）。**最新生效状态请以 [maintenance-log.md](maintenance-log.md) 和 [extensions/shell-guard/](../extensions/shell-guard/) 当前源码为准。**

---

## 1. 设计背景与核心决策

- **起因**：排查 Pi 执行 `find /` 全盘扫描 Maven 依赖阻塞 3 小时 33 分钟的问题，补齐无边界扫盘保护、分层默认超时与显式异步后台任务能力。
- **Phase 1（零工具覆盖止血）**：通过 `tool_call` 拦截高置信度全盘/盘符/家目录递归扫描（覆盖 `bash` 与 `powershell`），并按普通 `60s` / 搜索 `30s` / 构建 `600s`（受 `maxSeconds` 上限钳制）注入默认超时；普通同步命令保持 Pi 原生执行器与退出码契约。
- **Phase 2（显式异步后台 Bash）**：仅对显式传入 `background: true` 或 `yield_time_ms` 的 `bash` 接管后台执行；提供 `shell_task`（`list`/`status`/`output`/`wait`/`stdin`/`kill`）与 `/bg`（`list`/`status`/`logs`/`send`/`eof`/`kill`/`kill-all`）；支持管道 stdin/EOF、UTF-8 限长输出、仅返回 `running` 后激活 `notify_on_exit` 唤醒、Windows `taskkill /F /T` 尽力进程树清理与 `session_shutdown` 幂等回收。
- **2026-12-26 去耦合收口**：移除早期与 `pi-lens`/`context-mode` 绑定的阅读路由提示词，`shell-guard` 保持单一职责，不依赖或感知任何其他第三方扩展。
- **2026-12-29 治理接入**：与 `mini-subagent`、`pi-bot` 共用 `extensions/_shared/`（纯 Node 治理原语 + SDK 薄适配层）：`guard-only.ts`/`scope-guard.ts` 仍不提及任何其他扩展的工具名，仅通过能力探测（`shell_task`/FFF 是否激活）决定是否追加提示；`shell_task` 接入 `PollGuard` 熔断（第 3 次无进展先自动布防唤醒并返回 `wake_armed`）；跨回合纯短 `sleep` 累计 >= 30s 亦拦截；`/shell-guard` 底部显示会话级阻断/熔断计数；`getDefaultConfigPath()` 遵循 `PI_CODING_AGENT_DIR`；`ShellTasks.wait()` 挂起期间任务退出时由 `wait` 结果带回终止状态，不再重复投递 `followUp`。规则全文见 [governance-design.md](governance-design.md)。

---

## 2. 当前代码结构与已知限制

```text
F:\ai-project\my-pi-extentions\extensions\shell-guard\
├── index.ts          # 交互默认入口：guard-only + 后台 bash/shell_task（含后台策略提示）
├── guard-only.ts     # 纯护栏入口（仅 tool_call/超时钩子，不注册工具；mini-subagent 子会话加载此入口）
├── config.ts         # $PI_CODING_AGENT_DIR/shell-guard.json（默认 ~/.pi/agent）读取与 maxSeconds 上限收敛
├── scope-guard.ts    # 无边界递归扫描识别、同步长等待/轮询识别、cwd 追踪、分层超时判定（插件无关）
├── background.ts     # 显式后台 bash 包装、shell_task 工具（含 PollGuard 熔断与自动布防）、/bg 命令
├── shell-tasks.ts    # 会话级后台任务管理器、日志上限、管道交互、唤醒去重与进程树清理
└── __tests__/        # 59 项单元测试与钩子回归测试
```

共享依赖仅为 `../_shared/core/{repo-scope,utf8,poll-guard,diagnostics}.ts` 与 `../_shared/pi/{governance,capabilities}.ts`；不 import 任何其他扩展。

已知限制与按需增强触发条件见 [README.md](../README.md) 与 [maintenance-log.md](maintenance-log.md)。
