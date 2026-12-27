# my-pi-extentions

Pi coding agent 的本地扩展集合。**所有自研扩展源码统一放在 `F:\ai-project\my-pi-extentions\extensions\`，所有设计方案与维护日志统一放在 `F:\ai-project\my-pi-extentions\docs\`**；由 Pi 全局 `settings.json` 的 `extensions` 直接引用本目录，不需要将扩展复制到 `~/.pi/agent/extensions/`。

## 当前扩展

| 扩展 | 状态 | 设计文档 | 说明 |
|---|---|---|---|
| [shell-guard](extensions/shell-guard/) | Phase 1 + Phase 2 已实现 | [shell-guard-design.md](docs/shell-guard-design.md) | 全盘扫描保护、分层超时、Bash 后台任务、状态查询、取消与 stdin 交互 |
| [mini-subagent](extensions/mini-subagent/) | 已实现 | [mini-subagent-design.md](docs/mini-subagent-design.md) | 进程内轻量异步子 Agent（4 工具 + `/agents` + `git worktree` 隔离，替代 `pi-subagents`） |
| [pi-bot](extensions/pi-bot/) | Phase 1 + Phase 2 已实现 | [pi-bot-design.md](docs/pi-bot-design.md) | 基于 `herdr-core` (`hc`) + `herdr-app` 独立 Space 的多 Bot 联动扩展（4 工具 + `/bot`、分片信箱与任务 DAG、6 Bot 护栏、Profile/MEMORY、`git worktree` 隔离与回收、`dashboard.ts` 终端看板） |
| `pi-changes` | 规划中 | [maintenance-log.md](docs/maintenance-log.md) | 本轮变更追踪、Diff、检查点与选择性恢复 |
| `pi-permissions` | 规划中 | [maintenance-log.md](docs/maintenance-log.md) | 统一权限模式与执行边界 |
| `pi-ask-user` | 规划中 | [maintenance-log.md](docs/maintenance-log.md) | 结构化用户提问工具 |
| `pi-doctor` | 规划中 | [maintenance-log.md](docs/maintenance-log.md) | Pi、插件、工具与运行环境健康检查 |

## shell-guard 能力

- 默认阻断或确认高风险无边界扫描：`find /`、`rg --files /c`、`du -sh /`、根目录或实际家目录递归搜索、PowerShell 根目录递归等。
- 分层超时：普通命令默认 60 秒，搜索命令 30 秒，构建/测试命令 600 秒，最大上限 900 秒；用户配置的 `maxSeconds` 作为硬上限。
- 后台 Bash：
  - 显式传入 `background: true` 或 `yield_time_ms` 后使用托管执行。
  - 普通同步 `bash` 继续委托 Pi 原生执行器，保持退出码和输出契约。
  - `shell_task` 支持 `list`、`status`、`output`、`wait`、`stdin`、`kill`。
  - `/bg` 支持 `list`、`status`、`logs`、`send`、`eof`、`kill`、`kill-all`。
  - 默认最多 5 个运行中任务、20 个历史任务，每个任务日志最多 8 MiB。
- 交互边界：
  - stdin 使用普通管道，支持文本输入和 EOF，不提供 PTY。
  - 只有 `bash` 返回 `running` 后才允许 `notify_on_exit` 唤醒。
  - 拦截直接用 `bash/sh/pwsh/powershell/cmd` 启动裸交互式 Shell；通过 `shell_task` 发送的 stdin 不经过 `cc-safety-net` 或 `scope-guard` 检查。

### shell-guard 已知限制

- Windows 下父进程 PID 已退出时，`taskkill /T` 无法追踪孤儿子孙进程；代码会销毁管道并标记清理不确定，但不保证零残留。
- 不提供 PTY，需要完整终端能力的交互式程序暂不支持。
- 裸交互式 Shell 识别覆盖常见直接启动形式，不解析所有嵌套 Shell 包装。
- 托管命令的超时默认值由 Pi `tool_call` 钩子注入；绕过该钩子直接调用工具 SDK 时不会自动读取完整配置。
- 后台任务为会话级；会话结束、重载或历史淘汰时会尝试清理任务和日志，Windows 上若日志被外部进程占用，目录删除会容错跳过。

完整维护记录、当前基线与后续优化清单见 [维护日志](docs/maintenance-log.md)。

## 开发与验证

在仓库根目录运行：

```text
npm test
```

测试文件位置：

```text
extensions/**/__tests__/*.test.ts
```

当前 `shell-guard`、`mini-subagent` 与 `pi-bot` 均使用本机 Node.js 运行测试（共 119 项离线测试）。没有引入额外运行时依赖；Pi 扩展运行时使用 Pi 提供的 SDK 和 TypeScript 加载能力；`pi-bot/dashboard.ts` 为独立 Node v24 原生 TS 进程，不依赖 `typebox` 或 Pi SDK。

## 新增扩展约定

1. 每个扩展放在 `extensions/<name>/`，入口为 `index.ts` 或通过 `package.json` 声明。
2. 优先复用 Pi 原生工具、已装插件和现有项目流程，不重复实现已被覆盖的能力。
3. 新扩展的说明同步写入本 README 的扩展列表，并在 `docs/` 中补充设计、验收和已知限制。
4. 涉及文件修改、命令执行、权限或后台资源的扩展，需要补充正常路径、失败路径和清理路径测试。
