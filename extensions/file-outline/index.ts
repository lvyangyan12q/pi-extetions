import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { FILE_OUTLINE_LIMITS, outlineFile } from "./outline.ts";

const outlineParams = Type.Object({
  path: Type.String({ description: "File path (absolute or relative to workspace cwd)" }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Symbol offset for pagination (default 0)" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: FILE_OUTLINE_LIMITS.maxLimit, description: "Max symbols per page (default 80)" })),
  max_depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 6, description: "Maximum nesting depth (0 = top-level only)" })),
  kind: Type.Optional(Type.String({ description: "Optional symbol kind filter (e.g. class, method, function, endpoint, table, h2)" })),
});

export default function registerFileOutline(pi: ExtensionAPI) {
  pi.registerTool({
    name: "file_outline",
    label: "File outline",
    description:
      "Read-only structural outline of a single file with exact line ranges (Java/Kotlin, TS/JS, Python, Go, Rust, SQL, OpenAPI, YAML/JSON, Markdown, XML/MyBatis/POM). Output is strictly capped at <=3 KB UTF-8; use before read(offset, limit) on large files to jump directly to the needed section.",
    promptSnippet: "Inspect a single file's classes/methods/endpoints/headings with line numbers (<=3 KB) before partial read.",
    parameters: outlineParams,
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const rawPath = String(params.path ?? "").trim();
      if (!rawPath) throw new Error("path must be a non-empty string");
      const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
      const result = outlineFile(target, {
        offset: params.offset,
        limit: params.limit,
        maxDepth: params.max_depth,
        kind: params.kind,
      });
      return {
        content: [{ type: "text" as const, text: result.text }],
        structuredContent: {
          path: rawPath,
          language: result.language,
          total_lines: result.totalLines,
          total_symbols: result.totalSymbols,
          shown_count: result.shownCount,
          offset: result.offset,
          next_offset: result.nextOffset,
          truncated: result.truncated,
        },
        details: undefined,
      };
    },
  });
}
