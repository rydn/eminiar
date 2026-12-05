/**
 * The preview of an output that was too large to return whole (the full text is indexed, so a
 * preview only has to say what happened). A plain head and tail loses the one line that matters
 * when a build or test run fails in the middle, and spends its budget on a hundred "ok" lines
 * when it passes. This folds both: terminal escapes go, long runs of passing progress lines
 * collapse to one, and the error lines of the omitted middle are kept.
 *
 * Pure and bounded: every pass is linear in the text and no regex scans more than a line prefix.
 * With nothing to fold the result is the plain head, "… N chars omitted …", tail it always was.
 */

// CSI sequences (colours, cursor moves, erase) and OSC titles/hyperlinks; no backtracking.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point
const ANSI = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;

export function stripAnsi(text: string): string {
  return text.includes("\x1B") ? text.replace(ANSI, "") : text;
}

/** Runs shorter than this are not worth a placeholder. */
const MIN_RUN = 4;
/** The last lines hold the summary (counts, timings); they are never folded. */
const PROTECTED_TAIL = 15;
const LINE_PROBE = 400;
const ERROR_LINE_CAP = 200;
const ERROR_BUDGET = 1024;

// Lines that only say "this step went fine": runner progress, checkmarks, compiled-file chatter.
const PASS_LINE = [
  /^\s*(?:✓|✔|√|PASS\b|ok\b)/,
  /^\s*[.·]{3,}\s*(?:\[\s*\d+%\])?\s*$/,
  /^\S+\.(?:py|rb|php)\s+\.+(?:\s+\[\s*\d+%\])?\s*$/,
  /^\s*(?:\[\d+\/\d+\]|\[\s*\d+%\])\s+(?:Compiling|Building|Linking|Bundling|Generating)\b/i,
  /^\s*(?:Compiling|Compiled|Downloaded|Downloading|Fetching|Resolving)\s/,
  /^\s*test\s+\S+\s+\.\.\.\s+ok\s*$/,
];

// A zero count ("0 errors", "0 failed") is a pass line's summary, not a problem.
const ZERO_COUNT = /\b0\s+(?:errors?|failures?|failed|warnings?)\b/gi;
const ERROR_LINE =
  /\b(?:errors?|fail(?:ed|ures?|ing)?|panic(?:ked)?|exceptions?|traceback|fatal|segfault|assertion|denied|cannot|unable)\b|✗|✖|^\s*FAIL\b|\bE\s{2,}\S/i;

function isPassLine(line: string): boolean {
  const probe = line.length > LINE_PROBE ? line.slice(0, LINE_PROBE) : line;
  if (probe.trim() === "") return false;
  if (isErrorLine(probe)) return false;
  return PASS_LINE.some((re) => re.test(probe));
}

export function isErrorLine(line: string): boolean {
  const probe = line.length > LINE_PROBE ? line.slice(0, LINE_PROBE) : line;
  return ERROR_LINE.test(probe.replace(ZERO_COUNT, ""));
}

/** Collapse each run of at least MIN_RUN passing lines outside the protected tail. */
export function foldPassRuns(lines: string[]): { lines: string[]; collapsed: number } {
  const end = Math.max(0, lines.length - PROTECTED_TAIL);
  const out: string[] = [];
  let collapsed = 0;
  let i = 0;
  while (i < end) {
    if (!isPassLine(lines[i] as string)) {
      out.push(lines[i] as string);
      i++;
      continue;
    }
    // Blank lines between pass lines belong to the run; a blank at its end does not.
    let last = i;
    let j = i + 1;
    let count = 1;
    while (j < end) {
      const l = lines[j] as string;
      if (isPassLine(l)) {
        last = j;
        count++;
      } else if (l.trim() !== "") {
        break;
      }
      j++;
    }
    if (count >= MIN_RUN) {
      const sample = (lines[last] as string).trim().slice(0, 80);
      out.push(`… (${count} passing lines collapsed; last: ${sample})`);
      collapsed += count;
    } else {
      for (let k = i; k <= last; k++) out.push(lines[k] as string);
    }
    i = last + 1;
  }
  for (let k = end; k < lines.length; k++) out.push(lines[k] as string);
  return { lines: out, collapsed };
}

/** The first error lines of `middle`, one per line, within ERROR_BUDGET characters. */
function errorsOf(middle: string): { text: string; total: number } {
  const found: string[] = [];
  let total = 0;
  let used = 0;
  for (const raw of middle.split("\n")) {
    if (!isErrorLine(raw)) continue;
    total++;
    const line = raw.trim().slice(0, ERROR_LINE_CAP);
    if (used + line.length + 1 > ERROR_BUDGET) continue;
    found.push(line);
    used += line.length + 1;
  }
  return { text: found.join("\n"), total };
}

/**
 * `head` leading and `tail` trailing characters of `stdout`, folded. When the folded text fits
 * in head + tail it is returned whole; otherwise the omitted middle is replaced by a marker and,
 * when it holds error lines, the first of those.
 */
export function previewOutput(stdout: string, head: number, tail: number): string {
  const clean = stripAnsi(stdout);
  const { lines, collapsed } = foldPassRuns(clean.split("\n"));
  const folded = collapsed > 0 ? lines.join("\n") : clean;
  if (folded.length <= head + tail) return folded;

  const middle = folded.slice(head, folded.length - tail);
  const omitted = middle.length;
  const { text: errors, total } = errorsOf(middle);
  const parts = [folded.slice(0, head)];
  if (errors) {
    const more = total - errors.split("\n").length;
    parts.push(
      `\n… ${omitted} chars omitted; ${total} error line${total === 1 ? "" : "s"} in them${more > 0 ? ` (first ${total - more} shown)` : ""}:\n${errors}\n…\n`,
    );
  } else {
    parts.push(`\n… ${omitted} chars omitted …\n`);
  }
  if (tail > 0) parts.push(folded.slice(-tail));
  return parts.join("");
}
