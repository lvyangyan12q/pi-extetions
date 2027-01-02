import fs from "node:fs";
import path from "node:path";
import { clipUtf8Head, utf8ByteLength } from "../_shared/core/utf8.ts";

export const FILE_OUTLINE_LIMITS = {
  /** Maximum file size accepted for on-demand parsing (2 MiB). */
  maxFileBytes: 2 * 1024 * 1024,
  /** Hard UTF-8 byte ceiling for the formatted tool output (<= 3 KB). */
  maxOutputBytes: 3072,
  /** Default maximum number of symbols returned per call. */
  defaultLimit: 80,
  /** Upper bound for limit parameter. */
  maxLimit: 200,
  /** Bytes inspected from start of file to reject binary inputs. */
  binaryProbeBytes: 8192,
} as const;

export type OutlineLanguage =
  | "java"
  | "typescript"
  | "python"
  | "go"
  | "rust"
  | "sql"
  | "openapi"
  | "yaml"
  | "json"
  | "markdown"
  | "xml"
  | "text";

export interface OutlineSymbol {
  kind: string;
  name: string;
  line: number;
  endLine?: number;
  depth: number;
  detail?: string;
}

export interface OutlineOptions {
  offset?: number;
  limit?: number;
  maxDepth?: number;
  kind?: string;
  maxOutputBytes?: number;
}

export interface FileOutlineResult {
  path: string;
  language: OutlineLanguage;
  totalLines: number;
  totalSymbols: number;
  shownCount: number;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
  symbols: OutlineSymbol[];
  text: string;
}

const EXT_LANGUAGE: Record<string, OutlineLanguage> = {
  ".java": "java",
  ".kt": "java",
  ".kts": "java",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "typescript",
  ".jsx": "typescript",
  ".mjs": "typescript",
  ".cjs": "typescript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".sql": "sql",
  ".ddl": "sql",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".json": "json",
  ".md": "markdown",
  ".mdx": "markdown",
  ".xml": "xml",
  ".pom": "xml",
  ".xsd": "xml",
  ".wsdl": "xml",
};

export function detectLanguage(filePath: string, content: string): OutlineLanguage {
  const base = path.basename(filePath).toLowerCase();
  if (base === "pom.xml") return "xml";
  const ext = path.extname(base);
  const byExt = EXT_LANGUAGE[ext];
  if (byExt === "yaml" || byExt === "json") {
    if (isOpenApiContent(content, byExt)) return "openapi";
    return byExt;
  }
  return byExt ?? "text";
}

function isOpenApiContent(content: string, kind: "yaml" | "json"): boolean {
  const head = content.slice(0, 8192);
  if (kind === "yaml") {
    return /^\s*(?:openapi|swagger)\s*:/m.test(head) && /^\s*paths\s*:/m.test(content);
  }
  return /"(?:openapi|swagger)"\s*:/.test(head) && /"paths"\s*:/.test(content);
}

/** Strip comments and string literals on each line while preserving line count and brace positions. */
function stripCLikeCommentsAndStrings(lines: string[], allowTemplateLiterals: boolean): string[] {
  const cleaned: string[] = [];
  let inBlockComment = false;
  let inTemplate = false;
  for (const raw of lines) {
    let out = "";
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
          out += "  ";
        } else {
          out += " ";
        }
        continue;
      }
      if (inTemplate) {
        if (ch === "\\" && i + 1 < raw.length) { i++; out += "  "; continue; }
        if (ch === "`") inTemplate = false;
        out += " ";
        continue;
      }
      if (quote) {
        if (ch === "\\" && i + 1 < raw.length) { i++; out += "  "; continue; }
        if (ch === quote) quote = null;
        out += " ";
        continue;
      }
      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        out += "  ";
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += " ";
        continue;
      }
      if (allowTemplateLiterals && ch === "`") {
        inTemplate = true;
        out += " ";
        continue;
      }
      out += ch;
    }
    cleaned.push(out);
  }
  return cleaned;
}

function countBraces(line: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "{") open++;
    else if (line[i] === "}") close++;
  }
  return { open, close };
}

/** Find closing brace line for a block whose opening `{` appears on or shortly after `startIndex`. */
function findBraceBlockEnd(cleaned: string[], startIndex: number): number | undefined {
  let depth = 0;
  let seenOpen = false;
  let parens = 0;
  let returnType = false;
  const maxSearchOpen = Math.min(cleaned.length - 1, startIndex + 5);
  for (let i = startIndex; i < cleaned.length; i++) {
    const line = cleaned[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (!seenOpen) {
        if (ch === "(") parens++;
        if (ch === ")") parens--;
        if (parens > 0) continue;
      }
      if (ch === "{") {
        if (!seenOpen) returnType = /\)\s*:\s*$/.test(line.slice(0, j));
        depth++;
        seenOpen = true;
      } else if (ch === "}") {
        if (seenOpen) {
          depth--;
          if (depth === 0) {
            if (!returnType) return i + 1;
            seenOpen = false;
          }
        }
      } else if (!seenOpen && ch === ";" && i >= startIndex) {
        return i + 1;
      }
    }
    if (!seenOpen && i >= maxSearchOpen) return undefined;
  }
  return undefined;
}

function compactAnnotation(raw: string): string | null {
  const m = /^@([A-Za-z_][\w.]*)(?:\(([^)]{0,80})\))?/.exec(raw.trim());
  if (!m) return null;
  const name = m[1];
  const keepWithArg = /^(?:RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|Path|Scheduled|EventListener|KafkaListener|RabbitListener|Transactional)$/.test(name);
  const keepNameOnly = /^(?:RestController|Controller|Service|Repository|Component|Configuration|Mapper|Aspect|SpringBootApplication|Test|ParameterizedTest|BeforeEach|AfterEach)$/.test(name);
  if (keepWithArg) {
    const arg = m[2]?.trim().replace(/\s+/g, " ");
    return arg ? `@${name}(${arg})` : `@${name}`;
  }
  if (keepNameOnly) return `@${name}`;
  return null;
}

const JAVA_CONTROL_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "synchronized", "return", "throw", "new", "else", "do", "try", "case", "assert",
]);

function parseJava(lines: string[]): OutlineSymbol[] {
  const cleaned = stripCLikeCommentsAndStrings(lines, false);
  const symbols: OutlineSymbol[] = [];
  const typeStack: Array<{ name: string; braceDepth: number }> = [];
  let braceDepth = 0;
  let pendingAnnotations: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawTrim = lines[i].trim();
    const cleanLine = cleaned[i];
    const cleanTrim = cleanLine.trim();

    if (rawTrim.startsWith("@") && !/^@interface\b/.test(rawTrim)) {
      const compact = compactAnnotation(rawTrim);
      if (compact) pendingAnnotations.push(compact);
    } else if (cleanTrim === "") {
      // keep annotations across blank lines? reset only after non-annotation code
    }

    const pkgMatch = /^package\s+([\w.]+)\s*;?/.exec(cleanTrim);
    if (pkgMatch) {
      symbols.push({ kind: "package", name: pkgMatch[1], line: i + 1, depth: 0 });
      pendingAnnotations = [];
    } else {
      const typeMatch = /^(?:(?:public|protected|private|abstract|static|final|sealed|non-sealed|strictfp|data|open|internal)\s+)*(class|interface|enum|record|@interface|object)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(cleanTrim);
      if (typeMatch) {
        const kind = typeMatch[1] === "@interface" ? "annotation" : typeMatch[1];
        const name = typeMatch[2];
        const endLine = findBraceBlockEnd(cleaned, i);
        const depth = typeStack.length;
        const detail = pendingAnnotations.length > 0 ? pendingAnnotations.slice(-3).join(" ") : undefined;
        symbols.push({ kind, name, line: i + 1, endLine, depth, detail });
        pendingAnnotations = [];
        const { open } = countBraces(cleanLine);
        const targetDepth = braceDepth + 1;
        if (open > 0 || (i + 1 < cleaned.length && cleaned[i + 1].includes("{"))) {
          typeStack.push({ name, braceDepth: Math.max(1, targetDepth) });
        }
      } else if (typeStack.length > 0 && braceDepth === typeStack[typeStack.length - 1].braceDepth) {
        // Method, Kotlin fun, or constructor at direct class body depth
        const kotlinFun = /^(?:(?:public|protected|private|internal|override|suspend|inline|open|abstract|final|operator|infix|tailrec)\s+)*fun\s+(?:<[^>]+>\s*)?([\p{L}_$][\p{L}\p{N}_$.]*)\s*\(/u.exec(cleanTrim);
        const javaMethod = !kotlinFun && !cleanTrim.startsWith("@")
          ? /^(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>{;]+>\s+)?(?:[\p{L}\p{N}_$<>\[\].,?\s]+?\s+)?([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u.exec(cleanTrim)
          : null;
        const matchedName = kotlinFun ? kotlinFun[1] : javaMethod ? javaMethod[1] : null;
        if (matchedName && !JAVA_CONTROL_KEYWORDS.has(matchedName)) {
          // Confirm it's a declaration (ends with `{`, `)` on this/next line leading to `{` or abstract `;`, not a plain field assignment `=`).
          const beforeParen = cleanTrim.slice(0, cleanTrim.indexOf("("));
          const looksLikeCallOrAssign = !kotlinFun && (beforeParen.includes("=") ||
            (beforeParen.trim() !== typeStack[typeStack.length - 1].name && !/\s/.test(beforeParen.trim())));
          if (!looksLikeCallOrAssign) {
            const lookahead = cleaned.slice(i, Math.min(cleaned.length, i + 4)).join(" ");
            const hasBodyOrSig = /\{/.test(lookahead) || /\)\s*(?:throws\b[^;{]+)?[;{]/.test(lookahead);
            if (hasBodyOrSig) {
              const currentType = typeStack[typeStack.length - 1].name;
              const kind = matchedName === currentType ? "constructor" : "method";
              const endLine = findBraceBlockEnd(cleaned, i);
              const detail = pendingAnnotations.length > 0 ? pendingAnnotations.slice(-3).join(" ") : undefined;
              symbols.push({ kind, name: matchedName, line: i + 1, endLine, depth: typeStack.length, detail });
              pendingAnnotations = [];
            }
          }
        } else if (cleanTrim && !rawTrim.startsWith("@")) {
          pendingAnnotations = [];
        }
      } else if (cleanTrim && !rawTrim.startsWith("@")) {
        pendingAnnotations = [];
      }
    }

    const { open, close } = countBraces(cleanLine);
    braceDepth = Math.max(0, braceDepth + open - close);
    while (open + close > 0 && typeStack.length > 0 && braceDepth < typeStack[typeStack.length - 1].braceDepth) {
      typeStack.pop();
    }
  }
  return symbols;
}

const TS_CONTROL_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "new", "else", "do", "try", "case", "typeof", "delete", "void",
]);

function parseTypeScript(lines: string[]): OutlineSymbol[] {
  const cleaned = stripCLikeCommentsAndStrings(lines, true);
  const symbols: OutlineSymbol[] = [];
  const classStack: Array<{ braceDepth: number }> = [];
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const cleanLine = cleaned[i];
    const cleanTrim = cleanLine.trim();
    if (!cleanTrim) continue;

    if (braceDepth === 0) {
      const decl = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function|namespace)\s+([A-Za-z_$][\w$]*)/.exec(cleanTrim);
      if (decl) {
        const kind = decl[1];
        const name = decl[2];
        const endLine = (kind === "type") ? undefined : findBraceBlockEnd(cleaned, i);
        symbols.push({ kind, name, line: i + 1, endLine, depth: 0 });
        if (kind === "class") {
          const { open } = countBraces(cleanLine);
          if (open > 0 || (i + 1 < cleaned.length && cleaned[i + 1].includes("{"))) {
            classStack.push({ braceDepth: 1 });
          }
        }
      } else {
        // Exported or top-level arrow/function const: `export const foo = (...) => {` or `const foo = async function(`
        const arrow = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|function\b)/.exec(cleanTrim);
        if (arrow) {
          const endLine = findBraceBlockEnd(cleaned, i);
          symbols.push({ kind: "function", name: arrow[1], line: i + 1, endLine, depth: 0 });
        }
      }
    } else if (classStack.length > 0 && braceDepth === classStack[classStack.length - 1].braceDepth) {
      const methodMatch = /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(cleanTrim);
      if (methodMatch && !TS_CONTROL_KEYWORDS.has(methodMatch[1])) {
        const name = methodMatch[1];
        const endLine = findBraceBlockEnd(cleaned, i);
        symbols.push({ kind: name === "constructor" ? "constructor" : "method", name, line: i + 1, endLine, depth: classStack.length });
      }
    }

    const { open, close } = countBraces(cleanLine);
    braceDepth = Math.max(0, braceDepth + open - close);
    while (open + close > 0 && classStack.length > 0 && braceDepth < classStack[classStack.length - 1].braceDepth) {
      classStack.pop();
    }
  }
  return symbols;
}

function parsePython(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const stack: Array<{ indent: number; symbolIndex: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
      const finished = stack.pop()!;
      symbols[finished.symbolIndex].endLine = i;
    }
    const m = /^(?:async\s+)?(class|def)\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (m) {
      const depth = stack.length;
      const kind = m[1] === "class" ? "class" : (depth > 0 ? "method" : "function");
      const sym: OutlineSymbol = { kind, name: m[2], line: i + 1, depth };
      symbols.push(sym);
      stack.push({ indent, symbolIndex: symbols.length - 1 });
    }
  }
  for (const open of stack) symbols[open.symbolIndex].endLine = lines.length;
  return symbols;
}

function parseGo(lines: string[]): OutlineSymbol[] {
  const cleaned = stripCLikeCommentsAndStrings(lines, true);
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const trim = cleaned[i].trim();
    const pkg = /^package\s+(\w+)/.exec(trim);
    if (pkg) {
      symbols.push({ kind: "package", name: pkg[1], line: i + 1, depth: 0 });
      continue;
    }
    const typeMatch = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(trim);
    if (typeMatch) {
      symbols.push({ kind: typeMatch[2], name: typeMatch[1], line: i + 1, endLine: findBraceBlockEnd(cleaned, i), depth: 0 });
      continue;
    }
    const methodMatch = /^func\s*\(([^)]+)\)\s*([A-Za-z_]\w*)\s*\(/.exec(trim);
    if (methodMatch) {
      const recv = methodMatch[1].trim().split(/\s+/).pop() ?? "";
      symbols.push({ kind: "method", name: `${recv}.${methodMatch[2]}`, line: i + 1, endLine: findBraceBlockEnd(cleaned, i), depth: 0 });
      continue;
    }
    const funcMatch = /^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/.exec(trim);
    if (funcMatch) {
      symbols.push({ kind: "function", name: funcMatch[1], line: i + 1, endLine: findBraceBlockEnd(cleaned, i), depth: 0 });
    }
  }
  return symbols;
}

function parseRust(lines: string[]): OutlineSymbol[] {
  const cleaned = stripCLikeCommentsAndStrings(lines, false);
  const symbols: OutlineSymbol[] = [];
  const blockStack: Array<{ braceDepth: number }> = [];
  let braceDepth = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const trim = cleaned[i].trim();
    const item = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(mod|struct|enum|trait|impl|fn)\s+([A-Za-z_][\w:<>]*)/.exec(trim);
    if (item && braceDepth <= blockStack.length) {
      const kind = item[1] === "fn" ? (blockStack.length > 0 ? "method" : "function") : item[1];
      const endLine = findBraceBlockEnd(cleaned, i);
      symbols.push({ kind, name: item[2], line: i + 1, endLine, depth: blockStack.length });
      if ((item[1] === "impl" || item[1] === "trait" || item[1] === "mod") && cleaned[i].includes("{")) {
        blockStack.push({ braceDepth: braceDepth + 1 });
      }
    }
    const { open, close } = countBraces(cleaned[i]);
    braceDepth = Math.max(0, braceDepth + open - close);
    while (blockStack.length > 0 && braceDepth < blockStack[blockStack.length - 1].braceDepth) {
      blockStack.pop();
    }
  }
  return symbols;
}

function parseSql(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    if (line.includes("/*")) {
      const start = line.indexOf("/*");
      const end = line.indexOf("*/", start + 2);
      if (end === -1) {
        inBlockComment = true;
        line = line.slice(0, start);
      } else {
        line = line.slice(0, start) + line.slice(end + 2);
      }
    }
    const trim = line.replace(/--.*$/, "").trim();
    if (!trim) continue;
    const createMatch = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNIQUE\s+)?(TABLE|VIEW|MATERIALIZED\s+VIEW|INDEX|FUNCTION|PROCEDURE|TRIGGER|TYPE|SCHEMA|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:CONCURRENTLY\s+)?([`"\[\]\w.]+)/i.exec(trim);
    if (createMatch) {
      symbols.push({
        kind: createMatch[1].toLowerCase().replace(/\s+/g, "_"),
        name: createMatch[2].replace(/[`"\[\]]/g, ""),
        line: i + 1,
        depth: 0,
      });
      continue;
    }
    const alterMatch = /^ALTER\s+(TABLE|VIEW|INDEX|TYPE|SEQUENCE)\s+(?:IF\s+EXISTS\s+)?([`"\[\]\w.]+)/i.exec(trim);
    if (alterMatch) {
      symbols.push({
        kind: `alter_${alterMatch[1].toLowerCase()}`,
        name: alterMatch[2].replace(/[`"\[\]]/g, ""),
        line: i + 1,
        depth: 0,
      });
    }
  }
  return symbols;
}

function parseMarkdown(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      symbols.push({
        kind: `h${heading[1].length}`,
        name: heading[2].trim(),
        line: i + 1,
        depth: heading[1].length - 1,
      });
    }
  }
  // Fill section endLine for each heading based on the next heading of equal or shallower depth.
  for (let i = 0; i < symbols.length; i++) {
    let endLine = lines.length;
    for (let j = i + 1; j < symbols.length; j++) {
      if (symbols[j].depth <= symbols[i].depth) {
        endLine = symbols[j].line - 1;
        break;
      }
    }
    symbols[i].endLine = Math.max(symbols[i].line, endLine);
  }
  return symbols;
}

const HTTP_METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "trace"]);

function parseOpenApiYaml(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let section: "root" | "paths" | "schemas" | "other" = "root";
  let sectionIndent = -1;
  let pathsIndent = -1;
  let currentPathIndent = -1;
  let schemasIndent = -1;
  let currentEndpointIndex = -1;
  let currentEndpointIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();
    if (!trim || trim.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const keyMatch = /^(['"]?)([^'":\r\n][^:\r\n]*?)\1\s*:(?:\s*(.*))?$/.exec(trim);
    if (!keyMatch) continue;
    const key = keyMatch[2].trim();
    const rest = (keyMatch[3] ?? "").trim();

    if (indent === 0) {
      currentEndpointIndex = -1;
      if (key === "paths") {
        section = "paths";
        pathsIndent = indent;
        symbols.push({ kind: "section", name: "paths", line: i + 1, depth: 0 });
      } else if (key === "definitions") {
        section = "schemas";
        schemasIndent = indent;
        symbols.push({ kind: "section", name: "definitions", line: i + 1, depth: 0 });
      } else if (key === "components") {
        section = "other";
        sectionIndent = indent;
        symbols.push({ kind: "section", name: "components", line: i + 1, depth: 0 });
      } else if (key === "info" || key === "tags" || key === "servers") {
        section = "other";
        sectionIndent = indent;
        symbols.push({ kind: "section", name: key, line: i + 1, depth: 0 });
      } else {
        section = "other";
        sectionIndent = indent;
      }
      continue;
    }

    if (section === "other" && key === "schemas" && indent > sectionIndent) {
      section = "schemas";
      schemasIndent = indent;
      symbols.push({ kind: "section", name: "components.schemas", line: i + 1, depth: 1 });
      continue;
    }

    if (section === "paths") {
      if (indent > pathsIndent && key.startsWith("/")) {
        currentPathIndent = indent;
        currentEndpointIndex = -1;
        symbols.push({ kind: "path", name: key, line: i + 1, depth: 1 });
      } else if (currentPathIndent >= 0 && indent > currentPathIndent && HTTP_METHODS.has(key.toLowerCase())) {
        symbols.push({ kind: "endpoint", name: key.toUpperCase(), line: i + 1, depth: 2 });
        currentEndpointIndex = symbols.length - 1;
        currentEndpointIndent = indent;
      } else if (currentEndpointIndex >= 0 && indent > currentEndpointIndent && (key === "operationId" || key === "summary")) {
        const cleanVal = rest.replace(/^['"]|['"]$/g, "").trim();
        if (cleanVal) {
          const existing = symbols[currentEndpointIndex].detail;
          symbols[currentEndpointIndex].detail = existing ? `${existing} · ${cleanVal}` : cleanVal;
        }
      }
      continue;
    }

    if (section === "schemas") {
      if (indent <= schemasIndent) {
        section = "other";
      } else if (indent === schemasIndent + 2 || (schemasIndent === 0 && indent === 2)) {
        symbols.push({ kind: "schema", name: key, line: i + 1, depth: 2 });
      }
    }
  }
  return symbols;
}

// Keep source line numbers, but never interpret a literal or folded value as keys.
function withoutYamlScalars(lines: string[]): string[] {
  let parent = -1;
  return lines.map(line => {
    const trim = line.trimStart();
    const indent = line.length - trim.length;
    if (parent >= 0 && (!trim || indent > parent)) return "";
    parent = -1;
    if (!trim.startsWith("#") && /(?:^|:\s+|^-\s+)(?:[!&]\S+\s+){0,2}[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*(?:#.*)?$/.test(trim)) {
      parent = indent + (/^-\s+[^:]+:/.test(trim) ? 2 : 0);
    }
    return line;
  });
}

function parseYaml(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const indentLevels: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trim = raw.trim();
    if (!trim || trim.startsWith("#") || trim.startsWith("-")) continue;
    const keyMatch = /^(['"]?)([A-Za-z0-9_./$-][^:\r\n]*?)\1\s*:/.exec(trim);
    if (!keyMatch) continue;
    const indent = raw.length - raw.trimStart().length;
    while (indentLevels.length > 0 && indent <= indentLevels[indentLevels.length - 1]) {
      indentLevels.pop();
    }
    const depth = indentLevels.length;
    indentLevels.push(indent);
    // Keep top 3 hierarchy levels so Spring/CI configs stay compact and never leak values.
    if (depth <= 2) {
      symbols.push({ kind: "key", name: keyMatch[2].trim(), line: i + 1, depth });
    }
  }
  return symbols;
}

function parseJson(lines: string[], isOpenApi: boolean): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const pathStack: Array<{ key: string; depth: number; endpoint?: OutlineSymbol }> = [];
  let braceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const keyMatch = /^\s*"([^"]+)"\s*:\s*(\{)?/.exec(raw);
    if (keyMatch) {
      const key = keyMatch[1];
      const depth = Math.max(0, braceDepth - 1);
      const maxDepth = isOpenApi ? 3 : 2;
      const endpoint = pathStack.at(-1)?.endpoint;
      if (endpoint && depth === 3 && (key === "operationId" || key === "summary")) {
        const value = /^\s*"[^"]+"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(raw);
        if (value) {
          try {
            endpoint.detail = [endpoint.detail, JSON.parse(value[1])].filter(Boolean).join(" · ");
          } catch { /* Ignore incomplete JSON strings. */ }
        }
      }
      if (depth < maxDepth) {
        const parent = pathStack[pathStack.length - 1]?.key;
        let kind = "key";
        if (isOpenApi && parent === "paths" && key.startsWith("/")) kind = "path";
        else if (isOpenApi && parent?.startsWith("/") && HTTP_METHODS.has(key.toLowerCase()) && depth === 2) kind = "endpoint";
        else if (isOpenApi && (parent === "schemas" || parent === "definitions")) kind = "schema";
        symbols.push({ kind, name: kind === "endpoint" ? key.toUpperCase() : key, line: i + 1, depth });
      }
      if (keyMatch[2] === "{") {
        const last = symbols.at(-1);
        pathStack.push({ key, depth: braceDepth, endpoint: last?.line === i + 1 && last.kind === "endpoint" ? last : undefined });
      }
    }
    const { open, close } = countBraces(raw.replace(/"(?:[^"\\]|\\.)*"/g, ""));
    braceDepth = Math.max(0, braceDepth + open - close);
    while (pathStack.length > 0 && braceDepth <= pathStack[pathStack.length - 1].depth) {
      pathStack.pop();
    }
  }
  return symbols;
}

function parseXml(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const interestingTags = new Set([
    "mapper", "resultMap", "sql", "select", "insert", "update", "delete",
    "project", "modules", "properties", "dependencyManagement", "dependencies", "build", "profiles", "profile",
    "beans", "bean", "configuration", "appender", "logger",
  ]);
  for (let i = 0; i < lines.length; i++) {
    const trim = lines[i].trim();
    if (!trim || trim.startsWith("<!--") || trim.startsWith("<?") || trim.startsWith("</")) continue;
    const tagMatch = /^<([A-Za-z_][\w:.-]*)\b([^>]*)>/.exec(trim);
    if (!tagMatch) continue;
    const tag = tagMatch[1];
    if (!interestingTags.has(tag)) continue;
    const attrs = tagMatch[2] ?? "";
    const idMatch = /\b(?:id|name|namespace|class)\s*=\s*["']([^"']+)["']/.exec(attrs);
    const depth = (tag === "mapper" || tag === "project" || tag === "beans" || tag === "configuration") ? 0 : 1;
    symbols.push({
      kind: tag,
      name: idMatch ? idMatch[1] : tag,
      line: i + 1,
      depth,
    });
  }
  return symbols;
}

export function extractOutlineSymbols(content: string, language: OutlineLanguage): OutlineSymbol[] {
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  switch (language) {
    case "java": return parseJava(lines);
    case "typescript": return parseTypeScript(lines);
    case "python": return parsePython(lines);
    case "go": return parseGo(lines);
    case "rust": return parseRust(lines);
    case "sql": return parseSql(lines);
    case "openapi":
      return content.trimStart().startsWith("{") ? parseJson(lines, true) : parseOpenApiYaml(withoutYamlScalars(lines));
    case "yaml": return parseYaml(withoutYamlScalars(lines));
    case "json": return parseJson(lines, false);
    case "markdown": return parseMarkdown(lines);
    case "xml": return parseXml(lines);
    default: return [];
  }
}

function formatSymbolLine(sym: OutlineSymbol): string {
  const indent = "  ".repeat(Math.min(sym.depth, 5));
  const loc = sym.endLine && sym.endLine > sym.line ? `L${sym.line}-${sym.endLine}` : `L${sym.line}`;
  const detail = sym.detail ? ` [${sym.detail}]` : "";
  return `${indent}${loc.padEnd(10)} ${sym.kind} ${sym.name}${detail}`;
}

/** Build a bounded <= 3 KB UTF-8 structural outline for a single source/config/doc file. */
export function outlineFile(filePath: string, options: OutlineOptions = {}): FileOutlineResult {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }
  if (stat.size > FILE_OUTLINE_LIMITS.maxFileBytes) {
    throw new Error(`File too large for outline (${stat.size} bytes > ${FILE_OUTLINE_LIMITS.maxFileBytes} bytes limit)`);
  }

  const rawBuffer = fs.readFileSync(resolved);
  const probeLen = Math.min(rawBuffer.length, FILE_OUTLINE_LIMITS.binaryProbeBytes);
  for (let i = 0; i < probeLen; i++) {
    if (rawBuffer[i] === 0) {
      throw new Error(`Binary file is not supported by file_outline: ${filePath}`);
    }
  }

  const content = rawBuffer.toString("utf8");
  const totalLines = content === "" ? 0 : content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").length;
  const language = detectLanguage(resolved, content);
  let allSymbols = extractOutlineSymbols(content, language);

  if (typeof options.maxDepth === "number" && Number.isInteger(options.maxDepth) && options.maxDepth >= 0) {
    allSymbols = allSymbols.filter((s) => s.depth <= options.maxDepth!);
  }
  if (typeof options.kind === "string" && options.kind.trim()) {
    const want = options.kind.trim().toLowerCase();
    allSymbols = allSymbols.filter((s) => s.kind.toLowerCase() === want);
  }

  const totalSymbols = allSymbols.length;
  const offset = Math.max(0, Number.isInteger(options.offset) ? (options.offset ?? 0) : 0);
  const limit = Math.max(1, Math.min(FILE_OUTLINE_LIMITS.maxLimit, Number.isInteger(options.limit) ? (options.limit ?? FILE_OUTLINE_LIMITS.defaultLimit) : FILE_OUTLINE_LIMITS.defaultLimit));
  const maxOutputBytes = Math.max(512, Math.min(FILE_OUTLINE_LIMITS.maxOutputBytes, options.maxOutputBytes ?? FILE_OUTLINE_LIMITS.maxOutputBytes));

  const slice = allSymbols.slice(offset, offset + limit);
  const headerBase = `Outline: ${filePath} (${language}, ${totalLines} lines, ${totalSymbols} symbols)`;
  const footerReserve = 140;
  const budget = Math.max(256, maxOutputBytes - utf8ByteLength(headerBase) - footerReserve);

  const kept: OutlineSymbol[] = [];
  const linesOut: string[] = [];
  let usedBytes = 0;
  let truncatedByBytes = false;

  for (const sym of slice) {
    const formatted = clipUtf8Head(formatSymbolLine(sym), 220).text;
    const cost = utf8ByteLength(formatted) + 1;
    if (kept.length > 0 && usedBytes + cost > budget) {
      truncatedByBytes = true;
      break;
    }
    kept.push(sym);
    linesOut.push(formatted);
    usedBytes += cost;
  }

  const nextOffset = offset + kept.length < totalSymbols ? offset + kept.length : null;
  const truncated = truncatedByBytes || nextOffset !== null;
  const parts = [headerBase];
  if (kept.length === 0) {
    parts.push(totalSymbols === 0 ? "(no structural symbols detected)" : `(no symbols at offset ${offset}; total ${totalSymbols})`);
  } else {
    parts.push(...linesOut);
  }
  if (nextOffset !== null) {
    parts.push(`... (${offset + 1}-${offset + kept.length} of ${totalSymbols} shown; call file_outline with offset=${nextOffset} or max_depth=0)`);
  }

  let text = parts.join("\n");
  if (utf8ByteLength(text) > maxOutputBytes) {
    text = clipUtf8Head(text, maxOutputBytes).text;
  }

  return {
    path: filePath,
    language,
    totalLines,
    totalSymbols,
    shownCount: kept.length,
    offset,
    nextOffset,
    truncated,
    symbols: kept,
    text,
  };
}
