# `context-trim` 设计：早期大工具输出的按批微压缩

> 适用范围：`extensions/context-trim/`（2 个源文件 + 离线测试）。定位是 Pi 原生全量摘要压缩（默认按 `contextWindow - reserveTokens` 触发，如本机 1M 模型已调至 280k）之前的**中间层**：在全量压缩到来之前，先把早期 `read`/`bash`/`grep` 的大段原文换成首尾占位，推迟撞线并避免每次都从中段打断前缀缓存。零模型工具、零外部依赖、**绝不改写磁盘会话日志**。

## 1. 核心决策

1. **只在 `context` 钩子里做内存替换**：每次 LLM 请求前，Pi 把会话消息 `structuredClone` 后交给 `context` 处理器；本扩展返回新数组 `{ messages }`，未裁剪的消息按引用共享，被裁剪的消息是浅拷贝（只换 `content`）。不返回（`undefined`）时宿主保持原布局。会话 JSONL 原文不动。
2. **保护最近 `keepRecentToolResults = 8` 条 `toolResult` 原文**；只对更早、且文本字节数 `>= minBytesToTrim (4096 B)` 的 `toolResult` 感兴趣（字节数按各文本块分别统计，不含块间分隔）。
3. **按批冻结的 Sticky 水位线（保护 LLM 前缀缓存）**：绝不每轮各裁一条。维护“已冻结集合”（按 `toolCallId`，缺失时用稳定指纹 `role:toolName:timestamp:bytes:fnv1a#序号`，避免同工具同时间戳同大小的无 ID 条目碰撞）；尚未冻结的早期大输出先记为“待触发”，只有当待触发累计 `>= batchTriggerBytes (32 KiB)` 或 `>= batchTriggerCount (6 条)` 时，才**一次性**把当前全部候选加入冻结集合。一旦冻结，后续每一轮都生成**字节级完全一致**的占位文本（占位只由原文推导，不含时间戳或变化计数），两次批量之间前缀字节 100% 稳定。
4. **最小批间隔 `minTurnsBetweenBatches = 4`**：首批无冷却；冻结一批后，至少再经过 4 次 LLM 请求才允许下一次自动冻结（避免“连续出现 ≥ 32 KiB 大输出时每轮新冻 1 条”把前缀缓存打爆）。例外：待触发累计 `>= emergencyBytes (128 KiB)` 时立即冻结。`/context-trim now` 跳过冷却并清零计数；`session_compact` / `session_tree` / `session_start` 重置为“无冷却”。
5. **`reset` 真正恢复原文**：`reset()` 把当前冻结集合与待触发条目移入**忽略集合**并清空两者；`trim()` 跳过忽略集合中的条目（不计入待触发、不裁剪），因此同一批条目不会被下一轮立即重新冻结，而是持续以完整原文进入上下文，直到 `/context-trim now`（清空忽略集合并冻结当前全部达标早期项）、自动/手动压缩、切换分支或会话结束。
6. **Head + Tail 保留可读线索**：普通结果首 300 B + 尾 250 B；`isError: true` 放宽为首 550 B + 尾 450 B（首个报错行通常在头部）。全部经 `_shared/core/utf8.ts` 的 `clipUtf8Head` / `clipUtf8Tail`，按字节裁剪且绝不切坏多字节 UTF-8（中文/emoji）。只替换文本块；图片等非文本块按引用原样保留，占位放在第一个文本块的位置。纯图片结果永不裁剪。头尾只截断一次（`composePlaceholder`），占位文本与节省字节数同源。
7. **节省字节数按完整占位计算**：`savedBytes = Σ max(0, 原文字节 − 整段占位文本字节)`（含头部说明行与省略标记），不再虚高。
8. **占位格式（稳定）**：

   ```text
   [context-trim: trimmed <toolName> output (<origBytes>B -> <keptBytes>B; full output remains in session log)]
   <Head>
   ... (<omittedBytes>B omitted) ...
   <Tail>
   ```

9. **压缩交接提醒**：`session_compact` 清空冻结/待触发/忽略集合（压缩已重写早期历史），并累计次数；**自动**压缩（`threshold` / `overflow`）累计到第 3 次起，在有 UI 时 `ctx.ui.notify("本会话已自动压缩 N 次，建议完成当前阶段后 /new 开干净会话", "warning")`。手动 `/compact` 单独计数、不提醒。动态计数只走 `notify`，绝不写进 `systemPromptOptions.sections`。
10. **分支切换与 Fork**：Pi SDK 中 `/tree` 切分支触发 `session_tree` 事件（调用 `onBranchSwitch()`——清空冻结/待触发/忽略集合、冷却计数与最近统计，保留 `enabled` 与压缩计数并清除状态栏）；`/fork` 走 `session_start` 事件（调用 `clearSession()` 全量重置），两者分别覆盖、避免跨分支串态。
11. **安静的状态栏**：只有新一批冻结，或 `/context-trim now` / `off → on` 后的下一次请求才写一次短标 `✂ N 条 −X`（例如 `✂ 6 条 −25.4 KB`），稳定的冻结集不刷屏；`off` / `reset` / 压缩 / 切换分支 / 会话结束即清除。
12. **暂停的代价与原生压缩口径**：`/context-trim off` 的提示明确说明“已裁剪条目会立刻回到上下文，占用随之回涨”，暂停期间 `status` 的已裁剪/节省字节归零，但仍持续刷新当前请求的 `candidates`（保证 `now` 不使用过期候选）。另外 Pi 正常压缩判断优先使用模型返回的实际 `usage`（`agent-session.js`），仅在缺失 `usage` 时回退到基于原始会话消息的估算；原生摘要压缩读取的是会话原始日志条目，不受请求期裁剪影响。

## 2. 状态机与数据流

```text
session_start ──► enabled=true, frozen=∅, pending=∅, ignored=∅, counters=0, cooldown=warm
context(messages) ──► 早期(最近 8 条之外) && text≥4096B 的 toolResult = candidates
      ├─ 在 frozen   ──► 本轮渲染占位（字节稳定）
      ├─ 在 ignored  ──► 原文，且不计入 pending（reset 保留）
      └─ 其余        ──► 计入 pending
            └─ pending ≥ 128 KiB，或（冷却结束 && (pending ≥ 32 KiB 或 ≥ 6 条)）
                 ──► 全部加入 frozen，cooldown=0（newlyFrozen>0 → 状态栏短标）
没有命中任何冻结项 ──► 返回 undefined（宿主布局不动）
命中 ──► 返回新数组 { messages }（未命中项按引用共享）
/context-trim now ──► ignored=∅，candidates 全部加入 frozen，cooldown=0（下一次请求生效）
/context-trim off ──► context 钩子直接返回 undefined（原文），frozen 保留；on 恢复
/context-trim reset ──► frozen ∪ pending → ignored，frozen=∅，pending=∅，cooldown=warm
session_tree ──► frozen/pending/ignored/统计 清空，cooldown=warm（enabled 与压缩计数保留）
session_compact ──► frozen/pending/ignored 清空，cooldown=warm；自动计数++（≥3 提醒；手动单独计数）
session_shutdown ──► 全部清空
```

| 常量（`CONTEXT_TRIM_LIMITS`） | 值 | 含义 |
|---|---:|---|
| `keepRecentToolResults` | 8 | 保护窗口 |
| `minBytesToTrim` | 4096 B | 最小裁剪阈值 |
| `batchTriggerBytes` / `batchTriggerCount` | 32 KiB / 6 条 | 批量触发条件（任一满足，且冷却结束） |
| `minTurnsBetweenBatches` | 4 | 两次自动冻结之间至少间隔的 LLM 请求数（首批无冷却） |
| `emergencyBytes` | 128 KiB | 待触发累计超过即立即冻结，无视冷却 |
| `normalHeadBytes` / `normalTailBytes` | 300 / 250 B | 普通结果保留预算 |
| `errorHeadBytes` / `errorTailBytes` | 550 / 450 B | 失败结果保留预算 |
| `compactionReminderAt` | 3 | 自动压缩提醒阈值 |

## 3. 命令

1. **`/context`**（别名 `/context-view`、`/context-trim view`）：按需打开交互式上下文分布查看器（零每轮开销、不触发任何冻结或冷却推进）。以 Pi 真实 `ctx.getContextUsage()` 与最新 assistant provider `usage` 为锚点，展示：
   - 总 Token 占用、窗口占比进度条、距离本机自动压缩线的剩余余量，以及诚实标注的数据来源（`provider 实测` / `provider 实测 + N 条新消息估算` / `粗估`）；
   - 经验编码密度（`B/tok`）、前缀缓存命中率（`cacheRead / (input + cacheRead + cacheWrite)`）与 `context-trim` 节省字节；
   - 分类占比（System Prompt / 活跃工具定义 / 压缩摘要 / User / Assistant / Tool Results）按有效字节占比校准到真实 `usage`；
   - 按工具名汇总与经 `redact()` 脱敏的 Top-10 最大单条 `toolResult`（标出 `已裁剪`/`保护窗口`/`待触发`/`保留原文`）。
   - 交互快捷键：`↑↓`/`j`/`k`/`PgUp`/`PgDn`/`g`/`G` 滚动、`t` 立即冻结待触发早期大输出、`r` 刷新、`Esc`/`q` 关闭；无 `ui.custom` 宿主自动降级为 `notify` 纯文本报告。
   - **O(1) 常驻用量页脚（`USAGE_STATUS_KEY = "context-view"`）**：`message_end` 仅缓存最新一条有效 assistant `usage`（`agent_start`/`session_start`/`session_shutdown`/`session_tree`/`session_compact` 清空），`agent_end` 仅读取该单条缓存与 `ctx.model.contextWindow` 更新页脚 `ctx <used>/<trigger> · CH <pct>%`——**严禁每轮调用 `ctx.getContextUsage()` 或扫描 `event.messages` 分支**。

2. **`/context-trim [status|view|on|off|now|reset]`**

| 子命令 | 行为 |
|---|---|
| `status`（默认） | 启用状态 · 已裁剪条数（本请求节省字节）· 待触发条数/字节 · 已保留原文条数（reset 后）· 本会话自动压缩次数（手动次数） |
| `view` | 打开 `/context` 按需上下文分布查看器 |
| `on` / `off` | 当前会话开启/暂停；暂停时下一次请求恢复完整原文（占用回涨），冻结集合保留 |
| `now` | 立即冻结全部待触发项与被忽略项（跳过冷却，下一次请求生效）；无候选时明确提示 |
| `reset` | 冻结集合与待触发条目恢复完整原文并**保持不裁剪**，直到 `now`、压缩或切换分支；会话日志从未被改写 |

## 4. 代码布局

```text
extensions/context-trim/
├── index.ts             # Pi 入口：context / session_start / session_shutdown / session_compact / session_tree 钩子，/context 与 /context-trim 命令（SDK 仅类型引用）
├── trimmer.ts           # 纯 Node：CONTEXT_TRIM_LIMITS、占位构造、ContextTrimmer 状态机与只读 inspectEntries（仅依赖 _shared/core/utf8.ts）
├── viewer.ts            # 纯 Node：/context 分布分析器（真实 provider usage 校准、缓存命中率、脱敏 Top-10）与交互式覆盖层组件
└── __tests__/
    ├── context-trim.test.ts   # 11 项：前缀缓存稳定性与零 mutate、保护窗口/最小字节/双触发、冷却合并与紧急通道、isError 预算/UTF-8/图片、无 toolCallId 哈希指纹、reset 保留原文与分支切换、压缩清空与提醒、全子命令、/context 分布与覆盖层、四扩展冷加载 0 报错
    └── test-utils.ts          # jiti 加载与 Pi 路径
```

## 5. 已知限制

- **宿主在首次改动时会重排系统消息**：Pi 的 `emitContext` 对任一 `context` 处理器返回变更时，会把系统消息合并为一条前置 system message；这是每批次冻结时的一次性代价，之后前缀保持稳定（这也是“按批 + 冷却”而非“每轮”的原因）。
- 待触发统计基于**最近一次请求**的消息快照；`/context-trim now` 作用于该快照里识别到的候选（只保存键与字节数，不持有消息）。
- 被冻结条目若在后续请求中位于保护窗口内（理论上只发生在会话分支切换等极端场景），本轮不裁剪，待其移出窗口后再裁剪。
- 占位中的 `<keptBytes>` 是首尾文本的实际字节数（UTF-8 对齐后可能比预算少 1–3 字节），属正常现象。
- **暂停不等于节省**：`off` 后已裁剪条目立即回到上下文；Pi 正常按模型实际 `usage` 判断压缩阈值，无 `usage` 时的估算回退与原生摘要压缩读取原始会话日志，不受请求期裁剪影响。

## 2027-01-02 审计修订

Pi 返回 tokens=null 时忽略压缩前的 usage 与缓存命中率，按当前可见内容估算。排除重复系统消息和不进入上下文的命令，空激活工具集按零计。图片仅按每块 1024 字节估重，不计入文本裁剪收益。自动压缩关闭时不显示触发线，reserveTokens 显式为零时使用完整窗口，未配置时采用 Pi 1.11 默认值 16384。页脚仍只读取缓存的单条 usage。
