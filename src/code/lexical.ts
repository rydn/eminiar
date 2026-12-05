/**
 * A lexical outline for languages the tree-sitter graph does not parse: declarations found by
 * line patterns, with their end line found by matching braces (or indentation, or the next heading).
 * It is a map for deciding where to read, not a parse: macros, unusual layouts and code generated
 * from templates can hide or invent a symbol, and every answer that uses it says so.
 *
 * The scan looks at the top level and at members of containers (classes, impls, modules), and skips
 * the bodies of functions, so local variables and calls inside a function are never mistaken for
 * declarations. Comments and string contents are blanked first, keeping line numbers.
 */

export interface OutlineSymbol {
  kind: string;
  name: string;
  /** 1-based, inclusive. */
  start: number;
  end: number;
  depth: number;
  exported?: boolean;
}

export type LexLang =
  | "rust"
  | "java"
  | "kotlin"
  | "csharp"
  | "swift"
  | "c"
  | "cpp"
  | "ruby"
  | "shell"
  | "css"
  | "markdown"
  | "json"
  | "yaml";

const EXT: Record<string, LexLang> = {
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  swift: "swift",
  c: "c",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  rb: "ruby",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  css: "css",
  scss: "css",
  less: "css",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
};

export function lexicalLanguageOf(path: string): LexLang | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || path.lastIndexOf("/") > dot) return undefined;
  return EXT[path.slice(dot + 1).toLowerCase()];
}

/** Past this many symbols the outline stops: a generated file is not worth listing in full. */
export const MAX_SYMBOLS = 2000;
/** How far a declaration's body is searched for, in lines. */
const MAX_SCAN = 20_000;

// --- masking ---------------------------------------------------------------------------

interface MaskOptions {
  line?: string[];
  block?: boolean;
  /** Languages where a single quote opens a string (shell) rather than a char literal. */
  singleQuoteStrings?: boolean;
  triple?: boolean;
}

/** `text` with comments and the insides of strings replaced by spaces; same lines, same columns. */
export function maskSource(text: string, o: MaskOptions): string[] {
  const out: string[] = [];
  let inBlock = false;
  let inTriple = false;
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    let res = "";
    let i = 0;
    while (i < raw.length) {
      const rest = raw.slice(i, i + 3);
      if (inBlock) {
        if (raw.startsWith("*/", i)) {
          inBlock = false;
          res += "  ";
          i += 2;
        } else {
          res += " ";
          i++;
        }
        continue;
      }
      if (inTriple) {
        if (raw.startsWith('"""', i)) {
          inTriple = false;
          res += "   ";
          i += 3;
        } else {
          res += " ";
          i++;
        }
        continue;
      }
      if (o.block && raw.startsWith("/*", i)) {
        inBlock = true;
        res += "  ";
        i += 2;
        continue;
      }
      const lc = o.line?.find((m) => raw.startsWith(m, i));
      if (lc && (lc !== "#" || i === 0 || /\s/.test(raw[i - 1] as string))) {
        res += " ".repeat(raw.length - i);
        break;
      }
      if (o.triple && rest === '"""') {
        inTriple = true;
        res += "   ";
        i += 3;
        continue;
      }
      const ch = raw[i] as string;
      if (ch === '"' || (ch === "'" && o.singleQuoteStrings)) {
        let j = i + 1;
        while (j < raw.length && raw[j] !== ch) j += raw[j] === "\\" ? 2 : 1;
        res +=
          ch +
          " ".repeat(Math.max(0, Math.min(j, raw.length) - i - 1)) +
          (j < raw.length ? ch : "");
        i = j + 1;
        continue;
      }
      if (ch === "'") {
        // A char literal is 'x' or '\n'; anything else (a Rust lifetime 'a) is left alone.
        const m = /^'(?:\\.|[^\\'])'/.exec(raw.slice(i));
        if (m) {
          res += `'${" ".repeat(m[0].length - 2)}'`;
          i += m[0].length;
          continue;
        }
      }
      res += ch;
      i++;
    }
    out.push(res);
  }
  return out;
}

// --- the brace engine --------------------------------------------------------------------

interface Rule {
  re: RegExp;
  kind: string | ((m: RegExpExecArray) => string);
  name: (m: RegExpExecArray) => string | undefined;
  /** Members are listed under it; false skips the body. */
  container?: boolean;
  exported?: (line: string) => boolean;
}

/** Last line of the declaration that starts on `start`: its closing brace, or `start` when it has no body. */
function bodyEnd(m: string[], start: number): number {
  let paren = 0;
  let depth = 0;
  let opened = false;
  const stop = Math.min(m.length, start + MAX_SCAN);
  for (let i = start; i < stop; i++) {
    const line = m[i] as string;
    for (const ch of line) {
      if (ch === "(" || ch === "[") paren++;
      else if (ch === ")" || ch === "]") paren = Math.max(0, paren - 1);
      else if (!opened && paren === 0 && ch === ";") return start;
      else if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") {
        depth--;
        if (opened && depth <= 0) return i;
      }
    }
    if (!opened && paren === 0) {
      const next = (m[i + 1] ?? "").trimStart();
      const cont =
        /[,:]$|->$|\bwhere$/.test(line.trimEnd()) || /^(\{|where\b|->|throws\b|:\s)/.test(next);
      if (!cont) return start;
    }
  }
  return start;
}

function braceOutline(masked: string[], rules: Rule[]): OutlineSymbol[] {
  const out: OutlineSymbol[] = [];
  const open: number[] = [];
  let i = 0;
  while (i < masked.length && out.length < MAX_SYMBOLS) {
    while (open.length && (open[open.length - 1] as number) < i) open.pop();
    const line = masked[i] as string;
    let hit: { rule: Rule; m: RegExpExecArray } | undefined;
    if (line.trim()) {
      for (const rule of rules) {
        const m = rule.re.exec(line);
        if (m && rule.name(m)) {
          hit = { rule, m };
          break;
        }
      }
    }
    if (!hit) {
      i++;
      continue;
    }
    const end = bodyEnd(masked, i);
    const kind = typeof hit.rule.kind === "function" ? hit.rule.kind(hit.m) : hit.rule.kind;
    out.push({
      kind,
      name: hit.rule.name(hit.m) as string,
      start: i + 1,
      end: end + 1,
      depth: open.length,
      ...(hit.rule.exported ? { exported: hit.rule.exported(line) } : {}),
    });
    if (hit.rule.container && end > i) {
      open.push(end);
      i++;
    } else i = end + 1;
  }
  return out;
}

const ANN = String.raw`(?:@\w+(?:\([^)]*\))?\s+)*`;
const MODS = String.raw`${ANN}(?:(?:public|protected|private|internal|static|final|abstract|sealed|open|override|virtual|async|partial|readonly|unsafe|extern|synchronized|native|default|inline|data|inner|enum|annotation|companion|suspend|operator|infix|tailrec|external|const|lateinit|fileprivate|mutating|nonmutating|convenience|required|final|lazy|new)\s+)*`;
const NOT_CALL =
  /^(?:if|for|foreach|while|switch|catch|return|new|else|do|try|throw|using|lock|sizeof|typeof|nameof|assert|delete|goto|case)$/;
const named = (i: number) => (m: RegExpExecArray) => m[i];
/** The captured name, unless it or the word the line starts with is a statement keyword (`new Foo(`, `else if (`). */
const notKeyword = (i: number) => (m: RegExpExecArray) => {
  const first = m[0].trim().split(/\s+/)[0] as string;
  return m[i] && !NOT_CALL.test(m[i] as string) && !NOT_CALL.test(first) ? m[i] : undefined;
};
const isPub = (l: string) => /^\s*pub\b/.test(l);
const isPublic = (l: string) => /\bpublic\b/.test(l);

const RUST: Rule[] = [
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b(.*?)\s*\{?\s*$/,
    kind: "impl",
    name: (m) =>
      `impl${(m[1] ?? "").replace(/\s+where\b.*$/, "").replace(/\s*\{$/, "")}`
        .replace(/^impl<[^>]*>/, "impl")
        .trim(),
    container: true,
  },
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(trait|mod)\s+(\w+)/,
    kind: (m) => (m[1] === "mod" ? "module" : "trait"),
    name: named(2),
    container: true,
    exported: isPub,
  },
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|union|type)\s+(\w+)/,
    kind: (m) => m[1] as string,
    name: named(2),
    exported: isPub,
  },
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+|async\s+|unsafe\s+|extern\s+(?:"[^"]*"\s*)?)*fn\s+(\w+)/,
    kind: "function",
    name: named(1),
    exported: isPub,
  },
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?(\w+)\s*:/,
    kind: "constant",
    name: named(1),
    exported: isPub,
  },
  { re: /^\s*macro_rules!\s*(\w+)/, kind: "macro", name: named(1) },
];

const JAVA: Rule[] = [
  {
    re: new RegExp(String.raw`^\s*${MODS}(class|interface|enum|record|@interface)\s+(\w+)`),
    kind: (m) => (m[1] === "@interface" ? "annotation" : (m[1] as string)),
    name: named(2),
    container: true,
    exported: isPublic,
  },
  {
    re: new RegExp(String.raw`^\s*${MODS}(?:<[^>]+>\s+)?[\w.<>\[\],?&]+(?:\s*\[\])*\s+(\w+)\s*\(`),
    kind: "method",
    name: notKeyword(1),
    exported: isPublic,
  },
];

const KOTLIN: Rule[] = [
  {
    re: new RegExp(String.raw`^\s*${MODS}(class|interface|object)\s+(\w+)`),
    kind: (m) => m[1] as string,
    name: named(2),
    container: true,
    exported: (l) => !/\b(private|internal|protected)\b/.test(l),
  },
  {
    re: new RegExp(String.raw`^\s*${MODS}fun\s+(?:<[^>]+>\s+)?(?:[\w.<>?,\s]+\.)?(\w+)\s*\(`),
    kind: "function",
    name: named(1),
    exported: (l) => !/\b(private|internal|protected)\b/.test(l),
  },
];

const CSHARP: Rule[] = [
  {
    re: new RegExp(
      String.raw`^\s*${MODS}(class|interface|struct|enum|record|namespace)\s+([\w.]+)`,
    ),
    kind: (m) => m[1] as string,
    name: named(2),
    container: true,
    exported: isPublic,
  },
  {
    re: new RegExp(String.raw`^\s*${MODS}(?:[\w.<>\[\],?]+\s+)(\w+)\s*(?:<[^>]*>)?\s*\(`),
    kind: "method",
    name: notKeyword(1),
    exported: isPublic,
  },
];

const SWIFT: Rule[] = [
  {
    re: new RegExp(String.raw`^\s*${MODS}(class|struct|enum|protocol|extension|actor)\s+([\w.]+)`),
    kind: (m) => m[1] as string,
    name: named(2),
    container: true,
    exported: (l) => /\b(public|open)\b/.test(l),
  },
  {
    re: new RegExp(String.raw`^\s*${MODS}func\s+([^\s(<]+)`),
    kind: "function",
    name: named(1),
    exported: (l) => /\b(public|open)\b/.test(l),
  },
  {
    re: new RegExp(String.raw`^\s*${MODS}(init|deinit|subscript)\b[?!]?\s*[(<]`),
    kind: "function",
    name: named(1),
  },
];

const C_LIKE: Rule[] = [
  {
    re: /^\s*(?:typedef\s+)?(namespace|class|struct|union|enum(?:\s+class)?)\s+([A-Za-z_][\w:]*)\s*(?:final\s*)?(?::[^{;]*)?(?:\{|$)/,
    kind: (m) => (m[1] as string).replace(/\s+/g, " "),
    name: named(2),
    container: true,
  },
  {
    re: /^\s*(?!(?:if|for|while|switch|return|else|do|typedef|using|template|extern|case|goto|sizeof|delete|new|throw)\b)(?:[\w:<>,~*&\s]+?[\s*&])?(~?[A-Za-z_][\w:]*)\s*\(/,
    kind: "function",
    name: (m) => (m[0].includes("=") ? undefined : m[1]),
  },
];

const SHELL: Rule[] = [
  { re: /^\s*function\s+([\w.:-]+)\s*(?:\(\s*\))?\s*\{?/, kind: "function", name: named(1) },
  { re: /^\s*([\w.:-]+)\s*\(\s*\)\s*\{?/, kind: "function", name: named(1) },
];

const CSS: Rule[] = [
  {
    re: /^\s*(@(?:media|supports|layer|container|document|scope)\b[^{;]*?)\s*\{/,
    kind: "at-rule",
    name: (m) => m[1]?.trim().slice(0, 60),
    container: true,
  },
  {
    re: /^\s*(@(?:keyframes|font-face|mixin|function|page|property)\b[^{;]*?)\s*\{/,
    kind: "at-rule",
    name: (m) => m[1]?.trim().slice(0, 60),
  },
  { re: /^\s*([^\s@}/][^{};]*?)\s*\{/, kind: "selector", name: (m) => m[1]?.trim().slice(0, 60) },
];

const MASKS: Partial<Record<LexLang, MaskOptions>> = {
  rust: { line: ["//"], block: true },
  java: { line: ["//"], block: true, triple: true },
  kotlin: { line: ["//"], block: true, triple: true },
  csharp: { line: ["//"], block: true, triple: true },
  swift: { line: ["//"], block: true, triple: true },
  c: { line: ["//"], block: true },
  cpp: { line: ["//"], block: true },
  shell: { line: ["#"], singleQuoteStrings: true },
  css: { line: ["//"], block: true },
};

const RULES: Partial<Record<LexLang, Rule[]>> = {
  rust: RUST,
  java: JAVA,
  kotlin: KOTLIN,
  csharp: CSHARP,
  swift: SWIFT,
  c: C_LIKE,
  cpp: C_LIKE,
  shell: SHELL,
  css: CSS,
};

// --- other shapes ----------------------------------------------------------------------

function rubyOutline(text: string): OutlineSymbol[] {
  const lines = maskSource(text, { line: ["#"] });
  const out: OutlineSymbol[] = [];
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const open: number[] = [];
  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS; i++) {
    const line = lines[i] as string;
    while (open.length && (open[open.length - 1] as number) < i) open.pop();
    const m =
      /^\s*(class|module)\s+([\w:]+)/.exec(line) ??
      /^\s*def\s+((?:self\.)?[\w?!=[\]+\-*/<>%]+)/.exec(line);
    if (!m) continue;
    const isDef = m[0].trimStart().startsWith("def");
    let end = i;
    if (!/\bend\s*$/.test(line) && !(isDef && /\)\s*=|\bdef\s+\S+\s*=/.test(line))) {
      const ind = indentOf(line);
      for (let j = i + 1; j < lines.length && j < i + MAX_SCAN; j++) {
        const l = lines[j] as string;
        if (l.trim() && indentOf(l) === ind && /^\s*end\b/.test(l)) {
          end = j;
          break;
        }
      }
    }
    out.push({
      kind: isDef ? "method" : (m[1] as string),
      name: (isDef ? m[1] : m[2]) as string,
      start: i + 1,
      end: end + 1,
      depth: open.length,
    });
    if (!isDef && end > i) open.push(end);
    else if (isDef) i = end;
  }
  return out;
}

function markdownOutline(text: string): OutlineSymbol[] {
  const lines = text.split(/\r?\n/);
  const heads: Array<{ level: number; name: string; at: number }> = [];
  let fence: string | undefined;
  lines.forEach((l, i) => {
    const f = /^\s*(```|~~~)/.exec(l);
    if (f) fence = fence === f[1] ? undefined : (fence ?? (f[1] as string));
    if (fence || f) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m)
      heads.push({ level: (m[1] as string).length, name: (m[2] as string).slice(0, 80), at: i });
  });
  // A final newline ends the last line; it does not start another.
  const total = lines.length - (lines[lines.length - 1] === "" ? 1 : 0);
  const out: OutlineSymbol[] = [];
  const stack: number[] = [];
  heads.slice(0, MAX_SYMBOLS).forEach((h, k) => {
    while (stack.length && (stack[stack.length - 1] as number) >= h.level) stack.pop();
    const next = heads.slice(k + 1).find((n) => n.level <= h.level);
    out.push({
      kind: "heading",
      name: h.name,
      start: h.at + 1,
      end: next ? next.at : total,
      depth: stack.length,
    });
    stack.push(h.level);
  });
  return out;
}

function yamlOutline(text: string): OutlineSymbol[] {
  const lines = text.split(/\r?\n/);
  const keys: Array<{ name: string; at: number }> = [];
  lines.forEach((l, i) => {
    const m = /^([A-Za-z0-9_.\-"'][^:#]*?):(?:\s|$)/.exec(l);
    if (m && !l.startsWith("---"))
      keys.push({ name: (m[1] as string).replace(/^["']|["']$/g, ""), at: i });
  });
  return keys.slice(0, MAX_SYMBOLS).map((k, n) => {
    let end = (keys[n + 1]?.at ?? lines.length) - 1;
    while (end > k.at && /^\s*(#.*)?$/.test(lines[end] as string)) end--;
    return { kind: "key", name: k.name, start: k.at + 1, end: end + 1, depth: 0 };
  });
}

function jsonOutline(text: string): OutlineSymbol[] {
  const lines = text.split(/\r?\n/);
  const startDepth: number[] = [];
  let depth = 0;
  let inString = false;
  for (const l of lines) {
    startDepth.push(depth);
    for (let i = 0; i < l.length; i++) {
      const ch = l[i] as string;
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
    }
    inString = false;
  }
  const out: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS; i++) {
    if (startDepth[i] !== 1) continue;
    const m = /^\s*"((?:[^"\\]|\\.)*)"\s*:/.exec(lines[i] as string);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && (startDepth[j] as number) > 1) j++;
    out.push({ kind: "key", name: (m[1] as string).slice(0, 80), start: i + 1, end: j, depth: 0 });
  }
  return out;
}

/** The outline of `text` in `lang`, in source order; empty when nothing is recognised. */
export function lexicalOutline(lang: LexLang, text: string): OutlineSymbol[] {
  switch (lang) {
    case "ruby":
      return rubyOutline(text);
    case "markdown":
      return markdownOutline(text);
    case "yaml":
      return yamlOutline(text);
    case "json":
      return jsonOutline(text);
    default: {
      const rules = RULES[lang];
      const mask = MASKS[lang];
      return rules && mask ? braceOutline(maskSource(text, mask), rules) : [];
    }
  }
}
