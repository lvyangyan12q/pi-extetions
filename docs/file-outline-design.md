# `file-outline` 设计：单文件结构大纲定位

> 适用范围：`extensions/file-outline/`（2 个源文件 + 离线测试）。定位是 `read(offset, limit)` 之前的只读单文件目录工具：零外部 npm 依赖、零常驻进程、与 `shell-guard` 及其他扩展零耦合、单次输出严格控制在 **≤ 3 KB UTF-8**。

## 1. 核心决策

1. **单工具、极简 Schema**：只注册 1 个只读工具 `file_outline`（参数 Schema < 700 B UTF-8），不注册额外钩子、不维护常驻状态或索引守护进程。
2. **多语言覆盖（面向 Java/Spring/MyBatis/OpenAPI/SQL/TS 业务仓）**：
   - **Java / Kotlin**（`.java`/`.kt`/`.kts`）：提取 `package`、`class`/`interface`/`enum`/`record`/`@interface`/`object`、嵌套类、构造函数与方法（带起止行号 `Lstart-Lend` 及 Unicode 标识符支持）；自动提取关键注解与路由（`@RestController`/`@Service`/`@RequestMapping`/`@GetMapping`/`@PostMapping` 等），忽略字符串与块/行注释中的伪造符号。
   - **TypeScript / JavaScript**（`.ts`/`.tsx`/`.js`/`.jsx`/`.mts`/`.mjs`）：提取 `interface`、`type`、`enum`、`class`（含构造与方法）、顶层 `function` 与导出的箭头函数，跳过字符串、模板字面量与注释。
   - **Python / Go / Rust**：提取类/结构体/trait/impl/函数/方法及缩进或花括号起止行。
   - **SQL**（`.sql`/`.ddl`）：提取 `CREATE [OR REPLACE] TABLE/VIEW/INDEX/FUNCTION/PROCEDURE/TRIGGER/TYPE/SCHEMA` 与 `ALTER TABLE`（跳过 `--` 与 `/* ... */` 注释）。
   - **OpenAPI（YAML/JSON）**：自动识别 `openapi:` / `swagger:` + `paths:`，提取所有路由路径、HTTP 方法、`operationId`/`summary` 与 `components.schemas` / `definitions`。
   - **通用 YAML / JSON**：仅提取前 2–3 层键名与行号，**绝不输出配置值**（天然避免泄露 `application-*.yml` 中的密码或密钥）。
   - **Markdown**（`.md`/`.mdx`）：提取 `#`–`######` 标题与章节起止行，跳过 ` ``` ` / `~~~` 代码围栏内的伪标题。
   - **XML（MyBatis Mapper / Maven POM）**：提取 `<mapper>`、`<resultMap>`、`<sql>`、`<select|insert|update|delete id=...>` 与 `<modules>`、`<dependencies>`、`<build>`、`<profiles>`。
3. **硬边界与安全保护**：
   - 单次输出严格 `<= 3072 B` UTF-8（经 `_shared/core/utf8.ts` 字节裁剪，绝不切坏中文/emoji）；超限时返回 `next_offset`，支持 `offset`、`limit`（默认 80、上限 200）、`max_depth` 与 `kind` 过滤分页。
   - 仅接受常规文本文件：拒绝不存在路径、目录、前 8 KB 含 NUL 字节的二进制文件、以及超过 **2 MiB** 的超大文件。

## 2. 工具接口

`file_outline({ path, offset?, limit?, max_depth?, kind? })`

- `path`（必填）：文件路径（相对路径按 `ctx.cwd` 解析）。
- `offset` / `limit`：符号分页偏移与每页条数。
- `max_depth`：最大嵌套深度（`0` 仅看顶层类/章节）。
- `kind`：按符号类别过滤（如 `class`、`method`、`function`、`endpoint`、`table`、`h2`、`select`）。

## 3. 代码布局

```text
extensions/file-outline/
├── index.ts                     # Pi 入口：注册只读 file_outline 工具（SDK 仅类型引用）
├── outline.ts                   # 纯 Node 解析与 <=3 KB UTF-8 格式化（仅依赖 _shared/core/utf8.ts）
└── __tests__/
    └── file-outline.test.ts     # 5 项：Java/Spring、TS/Py/Go/Rust、SQL/OpenAPI/YAML/MD/XML、3 KB 上限/分页/边界拒绝、Pi 冷加载 0 报错
```

## 4. 已知限制

- 基于轻量词法/行扫描而非完整语言编译器 AST，极端宏展开、多行拆散的非常规方法签名或压缩成单行的 JSON/JS 无法完整展开；设计目标是零依赖快速定位大文件行号区间。
- `file_outline` 为只读单文件工具，不提供跨文件引用/调用链分析。

## 2027-01-02 审计修订

YAML 按缩进跳过字面和折叠标量正文，保留源行号。Java 覆盖接口签名、单行方法和另起一行的大括号。TypeScript 计算方法范围时跳过参数默认对象和对象返回类型。多行 OpenAPI JSON 从方法对象读取 operationId 和 summary，字符串内大括号不参与层级计算。解析仍采用轻量启发式规则。
