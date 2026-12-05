/**
 * Before / after comparison of usage around a point in time (when eminiar was installed, a rule
 * was added, a model changed). Pure over the usage rows.
 *
 * Totals are not comparable across periods of different length or busyness, so every metric is
 * per action, where an action is one tool call: "how many model turns did ten units of work
 * cost". The rows are observational, not an experiment: the model, the effort, the task mix and
 * the Claude Code version can all differ between the periods, and the payload says so.
 */

import type { ApiCallRow, ContextEventRow, ToolUseRow } from "../storage/types.js";
import { isRealCall, totals } from "./aggregate.js";

/** Fewer sessions or calls than this on a side and the comparison is anecdote. */
export const MIN_SESSIONS = 3;
export const MIN_CALLS = 30;
/** A relative change smaller than this reads as flat. */
export const FLAT_BELOW = 0.05;

export interface SideMetrics {
  label: "before" | "after";
  /** First and last API call on this side, or null when there was none. */
  from: number | null;
  to: number | null;
  sessions: number;
  calls: number;
  actions: number;
  costUsd: number;
  unpricedCalls: number;
  compactions: number;
  models: Record<string, number>;
  /** Null when the side has no actions (or no input, for the cache rate). */
  turnsPer10Actions: number | null;
  costPerAction: number | null;
  /** Input that was not a cache read: plain input plus cache writes. */
  freshInputPerAction: number | null;
  outputPerAction: number | null;
  resultCharsPerAction: number | null;
  errorRate: number | null;
  cacheHitRate: number | null;
  compactionsPerSession: number | null;
}

export interface MetricDelta {
  id: keyof SideMetrics;
  label: string;
  before: number | null;
  after: number | null;
  /** `relative` is (after − before) / before; `points` is after − before in percentage points. */
  kind: "relative" | "points";
  change: number | null;
  better: "lower" | "higher";
  verdict: "better" | "worse" | "flat" | "n/a";
}

export interface ComparePayload {
  split: number;
  window: number | null;
  before: SideMetrics;
  after: SideMetrics;
  deltas: MetricDelta[];
  warnings: string[];
}

const ratio = (n: number, d: number): number | null => (d > 0 ? n / d : null);

function side(
  label: SideMetrics["label"],
  calls: ApiCallRow[],
  uses: ToolUseRow[],
  events: ContextEventRow[],
): SideMetrics {
  const t = totals(calls);
  const actions = uses.length;
  const sessions = new Set(calls.map((c) => c.session_id)).size;
  // A loop, not Math.min(...ts): a long history would exceed the argument limit.
  let from: number | null = null;
  let to: number | null = null;
  for (const c of calls) {
    if (from === null || c.ts < from) from = c.ts;
    if (to === null || c.ts > to) to = c.ts;
  }
  const fresh = t.input + t.cacheCreate5m + t.cacheCreate1h;
  const results = uses.reduce((n, u) => n + (u.result_chars ?? 0), 0);
  const errors = uses.filter((u) => u.is_error).length;
  const denom = fresh + t.cacheRead;
  return {
    label,
    from,
    to,
    sessions,
    calls: t.calls,
    actions,
    costUsd: t.costUsd,
    unpricedCalls: t.unpricedCalls,
    compactions: events.length,
    models: t.models,
    turnsPer10Actions: ratio(t.calls * 10, actions),
    costPerAction: ratio(t.costUsd, actions),
    freshInputPerAction: ratio(fresh, actions),
    outputPerAction: ratio(t.output, actions),
    resultCharsPerAction: ratio(results, actions),
    errorRate: ratio(errors, actions),
    cacheHitRate: denom > 0 ? t.cacheRead / denom : null,
    compactionsPerSession: ratio(events.length, sessions),
  };
}

const METRICS: Array<Pick<MetricDelta, "id" | "label" | "kind" | "better">> = [
  { id: "turnsPer10Actions", label: "model turns / 10 actions", kind: "relative", better: "lower" },
  { id: "costPerAction", label: "cost / action", kind: "relative", better: "lower" },
  {
    id: "freshInputPerAction",
    label: "fresh input tokens / action",
    kind: "relative",
    better: "lower",
  },
  { id: "outputPerAction", label: "output tokens / action", kind: "relative", better: "lower" },
  {
    id: "resultCharsPerAction",
    label: "tool result chars / action",
    kind: "relative",
    better: "lower",
  },
  { id: "errorRate", label: "tool error rate", kind: "points", better: "lower" },
  { id: "cacheHitRate", label: "cache hit rate", kind: "points", better: "higher" },
  {
    id: "compactionsPerSession",
    label: "compactions / session",
    kind: "relative",
    better: "lower",
  },
];

function delta(m: (typeof METRICS)[number], before: SideMetrics, after: SideMetrics): MetricDelta {
  const b = before[m.id] as number | null;
  const a = after[m.id] as number | null;
  let change: number | null = null;
  if (b !== null && a !== null) {
    if (m.kind === "points") change = a - b;
    else if (b > 0) change = (a - b) / b;
  }
  // Points are on a 0..1 scale, so 0.05 is five percentage points: the same flat band.
  let verdict: MetricDelta["verdict"] = "n/a";
  if (change !== null) {
    if (Math.abs(change) < FLAT_BELOW) verdict = "flat";
    else verdict = change < 0 === (m.better === "lower") ? "better" : "worse";
  }
  return {
    id: m.id,
    label: m.label,
    before: b,
    after: a,
    kind: m.kind,
    change,
    better: m.better,
    verdict,
  };
}

/**
 * Compare the rows before `split` with those from it on. With `window` (ms) each side is limited
 * to that long next to the split, so the two cover equal time; without it each side is everything
 * on its side of the split.
 */
export function compareUsage(
  calls: ApiCallRow[],
  toolUses: ToolUseRow[],
  contextEvents: ContextEventRow[],
  split: number,
  window?: number,
): ComparePayload {
  const lo = window ? split - window : Number.NEGATIVE_INFINITY;
  const hi = window ? split + window : Number.POSITIVE_INFINITY;
  const part = <T extends { ts: number }>(rows: T[], after: boolean): T[] =>
    rows.filter((r) => (after ? r.ts >= split && r.ts < hi : r.ts >= lo && r.ts < split));
  const real = calls.filter(isRealCall);
  const before = side(
    "before",
    part(real, false),
    part(toolUses, false),
    part(contextEvents, false),
  );
  const after = side("after", part(real, true), part(toolUses, true), part(contextEvents, true));

  const warnings: string[] = [];
  for (const s of [before, after]) {
    if (!s.calls) warnings.push(`no API calls ${s.label} the split: nothing to compare against`);
    else if (s.sessions < MIN_SESSIONS || s.calls < MIN_CALLS)
      warnings.push(
        `${s.label}: ${s.sessions} session(s) and ${s.calls} call(s); under ${MIN_SESSIONS} sessions or ${MIN_CALLS} calls is anecdote, not evidence`,
      );
    if (s.calls && !s.actions)
      warnings.push(`${s.label}: no tool actions recorded, per-action figures are unavailable`);
    if (s.unpricedCalls)
      warnings.push(
        `${s.label}: ${s.unpricedCalls} call(s) use a model without a price and count as $0`,
      );
  }
  const span = (s: SideMetrics) => (s.from !== null && s.to !== null ? s.to - s.from : 0);
  if (!window && before.calls && after.calls) {
    const [a, b] = [span(before), span(after)];
    if (Math.max(a, b) > 2 * Math.min(a, b) && Math.min(a, b) > 0)
      warnings.push(
        "the two sides cover very different lengths of time; pass a window to compare equal periods",
      );
  }
  const mixes = (s: SideMetrics) => Object.keys(s.models).sort().join(",");
  if (before.calls && after.calls && mixes(before) !== mixes(after))
    warnings.push("the model mix differs between the sides, which alone can move cost and turns");
  warnings.push(
    "observational, not an experiment: effort, task mix and Claude Code version can differ between the periods",
  );

  return {
    split,
    window: window ?? null,
    before,
    after,
    deltas: METRICS.map((m) => delta(m, before, after)),
    warnings,
  };
}
