import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { utf8ByteLength } from "../../_shared/core/utf8.ts";
import { FILE_OUTLINE_LIMITS, detectLanguage, extractOutlineSymbols, outlineFile } from "../outline.ts";

const piRoot = path.join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent");

function tempDir(t: TestContext, prefix = "pi-file-outline-"): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Java/Spring outline extracts package, annotated controller, routes, nested types, constructor and methods while ignoring comments/strings", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "OrderController.java");
  fs.writeFileSync(file, [
    "package com.example.dcom.order;",
    "",
    "/* fake class Ignored { void nope() {} } */",
    "@RestController",
    '@RequestMapping("/api/v1/orders")',
    "public class OrderController {",
    "    private final String fake = \"public void notAMethod() {}\";",
    "",
    "    public OrderController(OrderService svc) {",
    "        this.svc = svc;",
    "    }",
    "",
    '    @GetMapping("/list")',
    "    public List<OrderDto> listOrders(String tenant) {",
    "        if (tenant == null) {",
    "            return List.of();",
    "        }",
    "        return svc.list(tenant);",
    "    }",
    "",
    '    @PostMapping("/create")',
    "    public OrderDto createOrder(@RequestBody CreateReq req) {",
    "        return svc.create(req);",
    "    }",
    "",
    "    public static class NestedHelper {",
    "        public void help() {",
    "            // no-op",
    "        }",
    "    }",
    "}",
  ].join("\n"), "utf8");

  const res = outlineFile(file);
  assert.equal(res.language, "java");
  assert.equal(res.truncated, false);
  assert.ok(utf8ByteLength(res.text) <= FILE_OUTLINE_LIMITS.maxOutputBytes);
  const names = res.symbols.map((s) => `${s.depth}:${s.kind}:${s.name}`);
  assert.deepEqual(names, [
    "0:package:com.example.dcom.order",
    "0:class:OrderController",
    "1:constructor:OrderController",
    "1:method:listOrders",
    "1:method:createOrder",
    "1:class:NestedHelper",
    "2:method:help",
  ]);
  assert.match(res.text, /class OrderController \[@RestController @RequestMapping\("\/api\/v1\/orders"\)\]/);
  assert.match(res.text, /method listOrders \[@GetMapping\("\/list"\)\]/);
  assert.match(res.text, /method createOrder \[@PostMapping\("\/create"\)\]/);
  assert.doesNotMatch(res.text, /Ignored|notAMethod/);
});

test("TypeScript, Python, Go and Rust outlines capture nested symbols and exact line ranges", (t) => {
  const dir = tempDir(t);

  const tsFile = path.join(dir, "service.ts");
  fs.writeFileSync(tsFile, [
    "export interface Options { timeout: number; }",
    "export type Result = string;",
    "export class Runner {",
    "  constructor(private readonly opts: Options) {}",
    "  async execute(cmd: string): Promise<Result> {",
    "    const tpl = `function fakeInTemplate() {}`;",
    "    return tpl + cmd;",
    "  }",
    "}",
    "export const helper = async (x: number) => {",
    "  return x + 1;",
    "};",
    "export function topLevel() {",
    "  return true;",
    "}",
  ].join("\n"), "utf8");
  const tsRes = outlineFile(tsFile);
  assert.equal(tsRes.language, "typescript");
  assert.deepEqual(tsRes.symbols.map((s) => `${s.depth}:${s.kind}:${s.name}:${s.line}`), [
    "0:interface:Options:1",
    "0:type:Result:2",
    "0:class:Runner:3",
    "1:constructor:constructor:4",
    "1:method:execute:5",
    "0:function:helper:10",
    "0:function:topLevel:13",
  ]);

  const pyFile = path.join(dir, "worker.py");
  fs.writeFileSync(pyFile, [
    "class Worker:",
    "    def __init__(self):",
    "        pass",
    "    async def run(self):",
    "        return 1",
    "",
    "def main():",
    "    return Worker()",
  ].join("\n"), "utf8");
  const pyRes = outlineFile(pyFile);
  assert.deepEqual(pyRes.symbols.map((s) => `${s.depth}:${s.kind}:${s.name}:${s.line}-${s.endLine}`), [
    "0:class:Worker:1-6",
    "1:method:__init__:2-3",
    "1:method:run:4-6",
    "0:function:main:7-8",
  ]);

  const goFile = path.join(dir, "srv.go");
  fs.writeFileSync(goFile, [
    "package srv",
    "type Server struct {",
    "  Port int",
    "}",
    "func (s *Server) Start() error {",
    "  return nil",
    "}",
    "func New() *Server {",
    "  return &Server{}",
    "}",
  ].join("\n"), "utf8");
  const goRes = outlineFile(goFile);
  assert.deepEqual(goRes.symbols.map((s) => `${s.kind}:${s.name}`), [
    "package:srv",
    "struct:Server",
    "method:*Server.Start",
    "function:New",
  ]);

  const rsFile = path.join(dir, "lib.rs");
  fs.writeFileSync(rsFile, [
    "pub struct Engine {",
    "    id: u32,",
    "}",
    "impl Engine {",
    "    pub fn run(&self) {",
    "    }",
    "}",
    "pub fn boot() {}",
  ].join("\n"), "utf8");
  const rsRes = outlineFile(rsFile);
  assert.deepEqual(rsRes.symbols.map((s) => `${s.depth}:${s.kind}:${s.name}`), [
    "0:struct:Engine",
    "0:impl:Engine",
    "1:method:run",
    "0:function:boot",
  ]);
});

test("SQL, OpenAPI YAML/JSON, general YAML (no secret values), Markdown (skipping fences), and XML/MyBatis outlines work cleanly", (t) => {
  const dir = tempDir(t);

  const sqlFile = path.join(dir, "V001__init.sql");
  fs.writeFileSync(sqlFile, [
    "-- CREATE TABLE ignored_comment (id int);",
    "/* CREATE TABLE ignored_block (id int); */",
    "CREATE TABLE IF NOT EXISTS public.orders (",
    "  id BIGINT PRIMARY KEY",
    ");",
    "CREATE UNIQUE INDEX idx_orders_code ON public.orders(code);",
    "CREATE OR REPLACE VIEW v_active_orders AS SELECT * FROM public.orders;",
    "ALTER TABLE public.orders ADD COLUMN status VARCHAR(32);",
  ].join("\n"), "utf8");
  const sqlRes = outlineFile(sqlFile);
  assert.deepEqual(sqlRes.symbols.map((s) => `${s.kind}:${s.name}:${s.line}`), [
    "table:public.orders:3",
    "index:idx_orders_code:6",
    "view:v_active_orders:7",
    "alter_table:public.orders:8",
  ]);

  const apiFile = path.join(dir, "openapi.yaml");
  fs.writeFileSync(apiFile, [
    "openapi: 3.0.3",
    "info:",
    "  title: DCOM API",
    "paths:",
    "  /api/orders:",
    "    get:",
    "      operationId: listOrders",
    "      summary: 查询工单列表",
    "    post:",
    "      summary: 创建工单",
    "components:",
    "  schemas:",
    "    OrderDto:",
    "      type: object",
  ].join("\n"), "utf8");
  const apiRes = outlineFile(apiFile);
  assert.equal(apiRes.language, "openapi");
  assert.match(apiRes.text, /path \/api\/orders/);
  assert.match(apiRes.text, /endpoint GET \[listOrders · 查询工单列表\]/);
  assert.match(apiRes.text, /endpoint POST \[创建工单\]/);
  assert.match(apiRes.text, /schema OrderDto/);

  // General YAML (Spring config): keys only, NEVER leaks secret values!
  const ymlFile = path.join(dir, "application-117.yml");
  fs.writeFileSync(ymlFile, [
    "spring:",
    "  datasource:",
    "    url: jdbc:postgresql://10.12.139.117:25433/db",
    "    password: SuperSecretPassword123!",
  ].join("\n"), "utf8");
  const ymlRes = outlineFile(ymlFile);
  assert.equal(ymlRes.language, "yaml");
  assert.match(ymlRes.text, /key datasource/);
  assert.match(ymlRes.text, /key password/);
  assert.doesNotMatch(ymlRes.text, /SuperSecretPassword123/, "config values are never printed in outline");

  // Markdown: ignores fenced headings and computes section endLine.
  const mdFile = path.join(dir, "spec.md");
  fs.writeFileSync(mdFile, [
    "# Overview",
    "intro",
    "```md",
    "# Not A Heading",
    "```",
    "## Details",
    "body",
    "### Sub",
    "tail",
  ].join("\n"), "utf8");
  const mdRes = outlineFile(mdFile);
  assert.deepEqual(mdRes.symbols.map((s) => `${s.kind}:${s.name}:${s.line}-${s.endLine}`), [
    "h1:Overview:1-9",
    "h2:Details:6-9",
    "h3:Sub:8-9",
  ]);

  // MyBatis XML Mapper.
  const xmlFile = path.join(dir, "OrderMapper.xml");
  fs.writeFileSync(xmlFile, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mapper namespace="com.example.OrderMapper">',
    '  <resultMap id="BaseMap" type="Order">',
    "  </resultMap>",
    '  <select id="selectByTenant" resultMap="BaseMap">',
    "    SELECT * FROM orders",
    "  </select>",
    '  <update id="updateStatus">',
    "    UPDATE orders SET status = #{status}",
    "  </update>",
    "</mapper>",
  ].join("\n"), "utf8");
  const xmlRes = outlineFile(xmlFile);
  assert.deepEqual(xmlRes.symbols.map((s) => `${s.kind}:${s.name}`), [
    "mapper:com.example.OrderMapper",
    "resultMap:BaseMap",
    "select:selectByTenant",
    "update:updateStatus",
  ]);
});

test("enforces <= 3 KB UTF-8 ceiling, pagination, maxDepth/kind filters, and rejects missing/dir/binary/oversized files", (t) => {
  const dir = tempDir(t);
  const bigJava = path.join(dir, "GiantService.java");
  const methods = Array.from({ length: 180 }, (_, i) => [
    `    public String handleBusinessOperationNumber${i}_中文方法(String input) {`,
    "        return input;",
    "    }",
  ].join("\n"));
  fs.writeFileSync(bigJava, `public class GiantService {\n${methods.join("\n")}\n}\n`, "utf8");

  const page1 = outlineFile(bigJava);
  assert.equal(page1.totalSymbols, 181);
  assert.equal(page1.truncated, true);
  assert.ok(page1.nextOffset !== null && page1.nextOffset > 1);
  assert.ok(utf8ByteLength(page1.text) <= FILE_OUTLINE_LIMITS.maxOutputBytes, `output must stay <= 3072B, got ${utf8ByteLength(page1.text)}`);
  assert.ok(!page1.text.includes("\uFFFD"), "UTF-8 safe clipping");

  const page2 = outlineFile(bigJava, { offset: page1.nextOffset! });
  assert.equal(page2.offset, page1.nextOffset);
  assert.ok(page2.shownCount > 0);
  assert.ok(utf8ByteLength(page2.text) <= FILE_OUTLINE_LIMITS.maxOutputBytes);

  const topOnly = outlineFile(bigJava, { maxDepth: 0 });
  assert.equal(topOnly.totalSymbols, 1);
  assert.equal(topOnly.symbols[0].name, "GiantService");

  const classesOnly = outlineFile(bigJava, { kind: "class" });
  assert.equal(classesOnly.totalSymbols, 1);

  assert.throws(() => outlineFile(path.join(dir, "missing.java")), /File not found/);
  assert.throws(() => outlineFile(dir), /not a regular file/);

  const binFile = path.join(dir, "bin.dat");
  fs.writeFileSync(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
  assert.throws(() => outlineFile(binFile), /Binary file is not supported/);

  const hugeFile = path.join(dir, "huge.ts");
  fs.writeFileSync(hugeFile, "a".repeat(FILE_OUTLINE_LIMITS.maxFileBytes + 16), "utf8");
  assert.throws(() => outlineFile(hugeFile), /File too large/);

  assert.equal(detectLanguage("foo.unknown", "hello"), "text");
  assert.deepEqual(extractOutlineSymbols("plain text", "text"), []);
});

test("extension registers single read-only file_outline tool with tiny schema and cold-loads in Pi with zero errors", async (t) => {
  const dir = tempDir(t);
  const sample = path.join(dir, "demo.ts");
  fs.writeFileSync(sample, "export function greet() { return 1; }\n", "utf8");

  const sdk = await import(pathToFileURL(path.join(piRoot, "dist/index.js")).href);
  const agentDir = tempDir(t, "pi-outline-agent-");
  const entry = path.resolve(import.meta.dirname, "../index.ts");
  const loader = new sdk.DefaultResourceLoader({
    cwd: dir,
    agentDir,
    settingsManager: sdk.SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [entry],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((item: any) => fs.realpathSync(item.resolvedPath ?? item.path) === fs.realpathSync(entry));
  assert.ok(ext, "file-outline loaded");
  assert.deepEqual([...ext.tools.keys()], ["file_outline"]);
  assert.deepEqual([...ext.commands.keys()], []);

  const tool = ext.tools.get("file_outline").definition;
  const schemaBytes = utf8ByteLength(JSON.stringify(tool.parameters));
  assert.ok(schemaBytes < 700, `tool schema should stay tiny (<700B), got ${schemaBytes}B`);

  const result = await tool.execute("call-1", { path: "demo.ts" }, undefined, undefined, { cwd: dir });
  assert.match(result.content[0].text, /function greet/);
  assert.equal(result.structuredContent.language, "typescript");
  assert.equal(result.structuredContent.total_symbols, 1);
});

test("YAML scalar bodies never expose credentials as keys", () => {
  const text = "credentials: |2-\n  user123:demo_password@server\nlist:\n  - >+ # folded\n    secret123:api\ncert: &pem !!str |\n  private:token\nlast: ok";
  assert.deepEqual(extractOutlineSymbols(text, "yaml").map(s => s.name), ["credentials", "list", "cert", "last"]);
});

test("declaration ranges skip parameter defaults and object return types", () => {
  const java = extractOutlineSymbols("public interface A\n{\n User get(Long id);\n void save(User u);\n default int size() { return 1; }\n}", "java");
  assert.deepEqual(java.map(s => s.name), ["A", "get", "save", "size"]);
  const ts = extractOutlineSymbols("class A {\n get(x = {}): { id: string } {\n return {id:'x'};\n }\n}", "typescript");
  assert.equal(ts[1].endLine, 4);
});

test("OpenAPI JSON endpoint details survive braces inside strings", () => {
  const text = JSON.stringify({ paths: { "/a": { get: { summary: "a }", operationId: "getA" } } } }, null, 2);
  assert.equal(extractOutlineSymbols(text, "openapi").find(s => s.kind === "endpoint")?.detail, "a } · getA");
});
