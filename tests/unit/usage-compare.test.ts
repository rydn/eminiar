import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../../src/config.js";
import type { ProjectContext } from "../../src/context.js";
import type { ApiCallRow, ContextEventRow, ToolUseRow } from "../../src/storage/types.js";
import { emUsage, parseWindow, renderCompare } from "../../src/tools/em_usage.js";
import { compareUsage, FLAT_BELOW, MIN_CALLS } from "../../src/usage/compare.js";

const HOUR = 36e5;
const DAY = 864e5;
const SPLIT = Date.UTC(2026, 10, 20);
let n = 0;

function call(ts: number, session: string, over: Partial<ApiCallRow> = {}): ApiCallRow {
  n += 1;
  return {
    request_id: `r${n}`,
    message_id: `m${n}`,
    session_id: session,
    agent_id: null,
    sidechain: 0,
    ts,
    model: "claude-sonnet-5-5",
    input_tokens: 100,
    output_tokens: 200,
    cache_create_5m: 100,
    cache_create_1h: 0,
    cache_read: 800,
    thinking_tokens: 0,
    web_searches: 0,
    web_fetches: 0,
    service_tier: null,
    speed: null,
    stop_reason: null,
    prompt_id: null,
    git_branch: null,
    cwd: null,
    effort: null,
    version: null,
    entrypoint: null,
    cost_usd: 0.01,
    priced: 1,
    ...over,
  };
}

function use(ts: number, over: Partial<ToolUseRow> = {}): ToolUseRow {
  n += 1;
  return {
    tool_use_id: `t${n}`,
    session_id: "s1",
    agent_id: null,
    ts,
    tool: "Read",
    input_chars: 10,
    result_chars: 1000,
    is_error: 0,
    request_id: null,
    ...over,
  };
}

/** `calls` calls over `sessions` sessions and `actions` tool uses, spread from `start`. */
function period(start: number, calls: number, sessions: number, actions: number, over = {}) {
  const c = Array.from({ length: calls }, (_, i) =>
    call(start + i * 60e3, `s${i % sessions}-${start}`, over),
  );
  const u = Array.from({ length: actions }, (_, i) => use(start + i * 30e3));
  return { c, u };
}

describe("compareUsage", () => {
  it("normalises per action, so a longer period is not mistaken for a worse one", () => {
    const before = period(SPLIT - 3 * DAY, 60, 4, 120);
    const after = period(SPLIT, 40, 4, 160);
    const p = compareUsage([...before.c, ...after.c], [...before.u, ...after.u], [], SPLIT);
    expect(p.before.calls).toBe(60);
    expect(p.after.actions).toBe(160);
    expect(p.before.turnsPer10Actions).toBeCloseTo(5, 5);
    expect(p.after.turnsPer10Actions).toBeCloseTo(2.5, 5);
    const turns = p.deltas.find((d) => d.id === "turnsPer10Actions");
    expect(turns?.change).toBeCloseTo(-0.5, 5);
    expect(turns?.verdict).toBe("better");
    expect(p.after.costPerAction).toBeCloseTo(0.4 / 160, 8);
  });

  it("measures fresh input as input plus cache writes, and the cache hit rate in points", () => {
    const before = period(SPLIT - DAY, 40, 4, 40);
    const after = period(SPLIT, 40, 4, 40, { cache_read: 100 });
    const p = compareUsage([...before.c, ...after.c], [...before.u, ...after.u], [], SPLIT);
    expect(p.before.freshInputPerAction).toBeCloseTo((40 * 200) / 40, 5);
    expect(p.before.cacheHitRate).toBeCloseTo(0.8, 5);
    expect(p.after.cacheHitRate).toBeCloseTo(100 / 300, 5);
    const hit = p.deltas.find((d) => d.id === "cacheHitRate");
    expect(hit?.kind).toBe("points");
    expect(hit?.change).toBeCloseTo(100 / 300 - 0.8, 5);
    expect(hit?.verdict).toBe("worse");
  });

  it("calls a change under the flat band flat, in either direction", () => {
    const before = period(SPLIT - DAY, 40, 4, 100);
    const after = period(SPLIT, 41, 4, 100);
    const p = compareUsage([...before.c, ...after.c], [...before.u, ...after.u], [], SPLIT);
    const t = p.deltas.find((d) => d.id === "turnsPer10Actions");
    expect(Math.abs(t?.change ?? 1)).toBeLessThan(FLAT_BELOW);
    expect(t?.verdict).toBe("flat");
  });

  it("limits each side to the window so the periods cover equal time", () => {
    const old = period(SPLIT - 10 * DAY, 50, 5, 50);
    const near = period(SPLIT - DAY, 30, 3, 60);
    const soon = period(SPLIT + HOUR, 30, 3, 60);
    const late = period(SPLIT + 9 * DAY, 50, 5, 50);
    const all = [...old.c, ...near.c, ...soon.c, ...late.c];
    const uses = [...old.u, ...near.u, ...soon.u, ...late.u];
    const wide = compareUsage(all, uses, [], SPLIT);
    expect(wide.before.calls).toBe(80);
    const p = compareUsage(all, uses, [], SPLIT, 2 * DAY);
    expect(p.window).toBe(2 * DAY);
    expect(p.before.calls).toBe(30);
    expect(p.after.calls).toBe(30);
    expect(p.before.actions).toBe(60);
  });

  it("counts compactions per session and tool errors", () => {
    const after = period(SPLIT, 40, 4, 50);
    const ev: ContextEventRow = {
      id: 1,
      session_id: "s0",
      ts: SPLIT + HOUR,
      kind: "compact",
    } as unknown as ContextEventRow;
    const errs = [
      ...after.u.slice(0, 40),
      ...after.u.slice(40).map((u) => ({ ...u, is_error: 1 })),
    ];
    const p = compareUsage(after.c, errs, [ev, ev], SPLIT);
    expect(p.after.compactions).toBe(2);
    expect(p.after.compactionsPerSession).toBeCloseTo(0.5, 5);
    expect(p.after.errorRate).toBeCloseTo(0.2, 5);
  });

  it("warns about small samples, an empty side, a model change and uneven spans", () => {
    const before = period(SPLIT - 30 * DAY, 5, 1, 10);
    const after = period(SPLIT, MIN_CALLS + 20, 4, 90, { model: "claude-opus-5-5" });
    const p = compareUsage([...before.c, ...after.c], [...before.u, ...after.u], [], SPLIT);
    const w = p.warnings.join("\n");
    expect(w).toMatch(/before: 1 session\(s\) and 5 call\(s\)/);
    expect(w).toContain("model mix differs");
    expect(w).toContain("observational, not an experiment");
    expect(compareUsage(after.c, after.u, [], SPLIT).warnings.join("\n")).toContain(
      "no API calls before the split",
    );
    const long = period(SPLIT - 20 * DAY, 40, 4, 40);
    const spread = long.c.map((c, i) => ({ ...c, ts: SPLIT - (i + 1) * DAY }));
    const uneven = compareUsage(
      [...spread, ...period(SPLIT, 40, 4, 40).c],
      [...long.u, ...period(SPLIT, 40, 4, 40).u],
      [],
      SPLIT,
    );
    expect(uneven.warnings.join("\n")).toContain("pass a window");
  });

  it("returns null per-action figures, not NaN, when a side has no actions", () => {
    const after = period(SPLIT, 40, 4, 0);
    const p = compareUsage(after.c, [], [], SPLIT);
    expect(p.after.turnsPer10Actions).toBeNull();
    expect(p.deltas.every((d) => d.change === null || Number.isFinite(d.change))).toBe(true);
    expect(p.warnings.join("\n")).toContain("no tool actions recorded");
  });

  it("skips synthetic calls", () => {
    const after = period(SPLIT, 40, 4, 40);
    const p = compareUsage(
      [...after.c, call(SPLIT + 1, "x", { model: "<synthetic>" })],
      after.u,
      [],
      SPLIT,
    );
    expect(p.after.calls).toBe(40);
  });
});

describe("renderCompare", () => {
  it("shows both sides, the verdict column and the warnings", () => {
    const before = period(SPLIT - DAY, 60, 4, 120);
    const after = period(SPLIT, 40, 4, 160);
    const out = renderCompare(
      compareUsage([...before.c, ...after.c], [...before.u, ...after.u], [], SPLIT),
    );
    expect(out).toMatch(/^compare at 2026-11-20 00:00 UTC, est\. at list price:/);
    expect(out).toMatch(/model turns \/ 10 actions\s+5\.00\s+2\.50\s+-50\.0%\s+better/);
    expect(out).toMatch(/cache hit rate\s+80%\s+80%\s+\+0\.0 pp\s+flat/);
    expect(out).toContain("warnings:");
  });
});

describe("parseWindow", () => {
  it("accepts hours, days and weeks of at least an hour and rejects the rest", () => {
    expect(parseWindow("48h")).toBe(48 * HOUR);
    expect(parseWindow("2w")).toBe(14 * DAY);
    expect(parseWindow(undefined)).toBeUndefined();
    for (const bad of ["30m", "0h", "abc", "-3d", "1e3d", "2026-01-01"])
      expect(() => parseWindow(bad), bad).toThrow(/invalid window/);
  });
});

describe("em_usage view compare", () => {
  const ctx = {
    root: "/tmp",
    id: "t",
    dbPath: "/tmp/t.db",
    config: ConfigSchema.parse({}),
  } as ProjectContext;
  const run = (args: Record<string, unknown>) =>
    emUsage.handler({ view: "compare", ...args } as never, ctx);

  it("asks for a split, and reports bad splits and windows without reading anything", async () => {
    const missing = await run({});
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("needs `split`");
    const badSplit = await run({ split: "yesterdayish" });
    expect(badSplit.isError).toBe(true);
    expect(badSplit.content[0]?.text).toContain("invalid since");
    const badWindow = await run({ split: "14d", window: "5m" });
    expect(badWindow.isError).toBe(true);
    expect(badWindow.content[0]?.text).toContain("invalid window");
  });
});
