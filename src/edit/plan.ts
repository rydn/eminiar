/**
 * Planning the edits to one file's text, in memory. Every hunk is located in the original text, so
 * the hunks of a file never see each other's changes; they must not overlap. Nothing here touches
 * the disk.
 */

export interface Hunk {
  target: string;
  replacement: string;
  /** Replace every occurrence; otherwise the target must occur exactly once in range. */
  replaceAll?: boolean | undefined;
  /** 1-based, inclusive: only occurrences that start on these lines count. */
  startLine?: number | undefined;
  endLine?: number | undefined;
}

export interface Span {
  /** Offsets into the original text. */
  from: number;
  to: number;
  text: string;
  /** 1-based line the span starts on in the original, and its length in lines before and after. */
  line: number;
  removedLines: number;
  addedLines: number;
  hunk: number;
}

export type Planned =
  | { ok: true; content: string; spans: Span[] }
  | { ok: false; errors: string[] };

const MAX_OCCURRENCES = 5000;

function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) out.push(i + 1);
  return out;
}

/** 1-based line of `offset`, by binary search over `starts`. */
function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const countLines = (s: string): number =>
  s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0);

/** True when every line break in `text` is CRLF. */
export function isCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
}

const clip = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shown = (s: string) => clip(s.replace(/\t/g, "→").trimEnd());

/** What a failed match looks like in the file: a line that differs only in whitespace, or the nearest by shared words. */
export function closestHint(content: string, target: string): string {
  const firstLine = target.split("\n").find((l) => l.trim()) ?? "";
  const want = firstLine.trim();
  if (!want) return "the target is only whitespace";
  const lines = content.split("\n");
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const wantSquashed = squash(want);
  let best = -1;
  let bestScore = 0;
  const wantTokens = new Set(want.match(/\w+/g) ?? []);
  const limit = Math.min(lines.length, 50_000);
  for (let i = 0; i < limit; i++) {
    const l = lines[i] as string;
    if (l.trim() === want) {
      return `line ${i + 1} has the same text with different indentation or spacing (tabs shown as →): ${shown(l)}`;
    }
    if (squash(l) === wantSquashed)
      return `line ${i + 1} differs only in inner spacing: ${shown(l)}`;
    if (!wantTokens.size) continue;
    const toks = l.match(/\w+/g) ?? [];
    let hit = 0;
    for (const t of toks) if (wantTokens.has(t)) hit++;
    const score = hit / Math.max(wantTokens.size, toks.length || 1);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore < 0.4)
    return "nothing similar in the file; re-read it, it may have changed";
  const around = [best - 1, best, best + 1]
    .filter((i) => i >= 0 && i < lines.length)
    .map((i) => `${i + 1}: ${shown(lines[i] as string)}`);
  return `closest is near line ${best + 1}:\n      ${around.join("\n      ")}`;
}

/** Apply `hunks` to `content`. `label` names the file in error messages. */
export function planHunks(label: string, content: string, hunks: Hunk[]): Planned {
  const errors: string[] = [];
  const crlf = isCrlf(content);
  const starts = lineStarts(content);
  const spans: Span[] = [];
  for (const [k, h] of hunks.entries()) {
    const n = k + 1;
    // A CRLF file is edited with LF text: the hunk's line breaks follow the file.
    const fix = (s: string) => (crlf && !s.includes("\r\n") ? s.replace(/\n/g, "\r\n") : s);
    const target = fix(h.target);
    const replacement = fix(h.replacement);
    if (target === "") {
      errors.push(`${label}: hunk ${n} has an empty target`);
      continue;
    }
    const found: number[] = [];
    for (
      let i = content.indexOf(target);
      i !== -1 && found.length < MAX_OCCURRENCES;
      i = content.indexOf(target, i + 1)
    ) {
      const line = lineOf(starts, i);
      if (h.startLine !== undefined && line < h.startLine) continue;
      if (h.endLine !== undefined && line > h.endLine) continue;
      found.push(i);
    }
    const range =
      h.startLine !== undefined || h.endLine !== undefined
        ? ` in lines ${h.startLine ?? 1}-${h.endLine ?? "end"}`
        : "";
    if (!found.length) {
      errors.push(
        `${label}: hunk ${n} target not found${range}; ${closestHint(content, h.target)}`,
      );
      continue;
    }
    if (found.length > 1 && !h.replaceAll) {
      const at = found
        .slice(0, 6)
        .map((i) => lineOf(starts, i))
        .join(", ");
      errors.push(
        `${label}: hunk ${n} target occurs ${found.length} times${range} (lines ${at}${found.length > 6 ? ", …" : ""}); add surrounding lines to make it unique, pass start_line/end_line, or replace_all`,
      );
      continue;
    }
    for (const at of h.replaceAll ? found : [found[0] as number]) {
      spans.push({
        from: at,
        to: at + target.length,
        text: replacement,
        line: lineOf(starts, at),
        removedLines: countLines(target),
        addedLines: countLines(replacement),
        hunk: n,
      });
    }
  }
  if (errors.length) return { ok: false, errors };

  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < spans.length; i++) {
    const [p, c] = [spans[i - 1] as Span, spans[i] as Span];
    if (c.from < p.to) {
      return {
        ok: false,
        errors: [
          `${label}: hunks ${p.hunk} and ${c.hunk} overlap at line ${c.line}; merge them into one hunk`,
        ],
      };
    }
  }
  let out = "";
  let at = 0;
  for (const s of spans) {
    out += content.slice(at, s.from) + s.text;
    at = s.to;
  }
  out += content.slice(at);
  return { ok: true, content: out, spans };
}

/**
 * A compact unified-style diff of `spans`: whole lines, two lines of context, a long change cut.
 * A span covers part of a line as often as whole lines, so each is widened to the lines it touches
 * and the added side is those lines with the replacement put in.
 */
export function renderDiff(
  label: string,
  content: string,
  spans: Span[],
  maxChangeLines = 30,
): string {
  const starts = lineStarts(content);
  const lines = content.split("\n");
  const view = (l: string) => clip(l.replace(/\r$/, ""), 160);
  const cut = (arr: string[]) =>
    arr.length > maxChangeLines
      ? [...arr.slice(0, maxChangeLines), `… ${arr.length - maxChangeLines} more line(s)`]
      : arr;
  const out: string[] = [];
  for (const s of spans) {
    const firstLine = lineOf(starts, s.from);
    const lastLine = lineOf(starts, Math.max(s.from, s.to - 1));
    const lineFrom = starts[firstLine - 1] as number;
    const lineTo = lastLine < starts.length ? (starts[lastLine] as number) - 1 : content.length;
    const removed = content.slice(lineFrom, lineTo).split("\n");
    const addedText =
      content.slice(lineFrom, s.from) +
      s.text +
      (s.to <= lineTo ? content.slice(s.to, lineTo) : "");
    const added = addedText === "" ? [] : addedText.replace(/\n$/, "").split("\n");
    out.push(`@@ ${label}:${firstLine} @@`);
    for (const l of lines.slice(Math.max(0, firstLine - 3), firstLine - 1)) out.push(` ${view(l)}`);
    for (const l of cut(removed)) out.push(`-${view(l)}`);
    for (const l of cut(added)) out.push(`+${view(l)}`);
    for (const l of lines.slice(lastLine, lastLine + 2)) out.push(` ${view(l)}`);
  }
  return out.join("\n");
}
