/**
 * Fuzzy path matching: the query's characters must appear in the path in order. A match scores
 * higher for each character in the file name, for runs of consecutive characters and for
 * characters at a word start (after `/ . _ -` or a lower-to-upper step), and a query that is a
 * substring of the file name scores highest of all. Shorter paths win a tie.
 */
export function fuzzyScore(query: string, path: string): number | undefined {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return undefined;
  const lower = path.toLowerCase();
  const base = path.lastIndexOf("/") + 1;
  let score = 0;
  let at = 0;
  let prev = -2;
  for (const ch of q) {
    const i = lower.indexOf(ch, at);
    if (i === -1) return undefined;
    score += 1;
    if (i >= base) score += 3;
    if (i === prev + 1) score += 4;
    const before = i === 0 ? "/" : (path[i - 1] as string);
    const here = path[i] as string;
    if (/[/._-]/.test(before) || (/[a-z]/.test(before) && /[A-Z]/.test(here))) score += 5;
    prev = i;
    at = i + 1;
  }
  if (lower.slice(base).includes(q)) score += 40;
  return score - path.length * 0.01;
}

/** The best `limit` paths for `query`, best first. */
export function rankPaths(query: string, paths: string[], limit: number): string[] {
  const scored: Array<{ p: string; s: number }> = [];
  for (const p of paths) {
    const s = fuzzyScore(query, p);
    if (s !== undefined) scored.push({ p, s });
  }
  scored.sort((a, b) => b.s - a.s || a.p.length - b.p.length || (a.p < b.p ? -1 : 1));
  return scored.slice(0, limit).map((x) => x.p);
}
