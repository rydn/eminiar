/**
 * Share `budget` characters among sections of lines. A section that fits its equal share keeps
 * all its lines and hands the rest to the others; a longer one is cut to its share with a note
 * of how many lines went. The first line of a section (its header) always stays.
 */
export function fitSections(sections: string[][], budget: number): string[][] {
  const size = (s: string[]) => s.reduce((n, l) => n + l.length + 1, 0);
  const order = sections
    .map((_, i) => i)
    .sort((a, b) => size(sections[a] as string[]) - size(sections[b] as string[]));
  let left = Math.max(0, budget);
  const out: string[][] = new Array(sections.length);
  order.forEach((idx, k) => {
    const s = sections[idx] as string[];
    const share = Math.floor(left / (order.length - k));
    if (size(s) <= share) {
      out[idx] = s;
      left -= size(s);
      return;
    }
    const kept: string[] = [s[0] as string];
    let used = (s[0] as string).length + 1;
    for (let i = 1; i < s.length; i++) {
      const cost = (s[i] as string).length + 1;
      if (used + cost > share) break;
      kept.push(s[i] as string);
      used += cost;
    }
    const cut = s.length - kept.length;
    if (cut > 0)
      kept.push(
        `… ${cut} more line${cut === 1 ? "" : "s"} (raise max_tokens or limit, or narrow with path / glob)`,
      );
    out[idx] = kept;
    left -= used;
  });
  return out;
}
