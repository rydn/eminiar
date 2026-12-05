import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** One file's change: `before` is null for a file that does not exist yet. */
export interface PlannedWrite {
  abs: string;
  before: string | null;
  after: string;
}

/** Edits run one at a time in this process: two overlapping commits could each undo the other's rollback. */
let tail: Promise<unknown> = Promise.resolve();

export function serialized<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => undefined);
  return run;
}

export const BOM = "﻿";

/** A file's text for editing: strict UTF-8, no NUL. The BOM is returned apart so it can be put back. */
export function readText(
  abs: string,
  maxBytes: number,
): { text: string; bom: boolean } | { error: string } {
  let buf: Buffer;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return { error: "not a regular file" };
    if (st.size > maxBytes) return { error: `larger than ${maxBytes} bytes` };
    buf = readFileSync(abs);
  } catch (err) {
    return {
      error:
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "file not found"
          : (err as Error).message,
    };
  }
  if (buf.subarray(0, 8000).includes(0)) return { error: "binary file" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return { error: "not valid UTF-8" };
  }
  return text.startsWith(BOM) ? { text: text.slice(1), bom: true } : { text, bom: false };
}

/**
 * Write every plan or none. Each file is written next to its target and renamed over it, so a
 * reader never sees half a file; if anything fails, the files already changed are put back and
 * the files and directories this call created are removed. A file that changed on disk since it
 * was read stops the whole commit before anything is written.
 */
export function commitAll(
  plans: PlannedWrite[],
  /** Runs before each rename with its index; a test makes it throw to exercise the rollback. */
  hooks: { beforeRename?: (index: number) => void } = {},
): { rollbackFailures: string[] } {
  for (const p of plans) {
    if (p.before === null) {
      if (existsSync(p.abs)) throw new Error(`${p.abs} appeared on disk since it was checked`);
    } else {
      const now = readText(p.abs, Number.MAX_SAFE_INTEGER);
      const current = "error" in now ? undefined : (now.bom ? BOM : "") + now.text;
      if (current === undefined || current !== p.before)
        throw new Error(`${p.abs} changed on disk since it was read`);
    }
  }
  const createdDirs: string[] = [];
  const temps: string[] = [];
  const done: PlannedWrite[] = [];
  const rollbackFailures: string[] = [];
  try {
    for (const p of plans) {
      const dir = dirname(p.abs);
      const missing: string[] = [];
      for (let d = dir; !existsSync(d); d = dirname(d)) missing.push(d);
      for (const d of missing.reverse()) {
        mkdirSync(d);
        createdDirs.push(d);
      }
      const tmp = join(dir, `.${basename(p.abs)}.em-edit-${randomBytes(4).toString("hex")}.tmp`);
      temps.push(tmp);
      writeFileSync(tmp, p.after, { flag: "wx" });
      if (p.before !== null) chmodSync(tmp, statSync(p.abs).mode & 0o7777);
    }
    for (const p of plans) {
      hooks.beforeRename?.(done.length);
      renameSync(temps[done.length] as string, p.abs);
      done.push(p);
    }
  } catch (err) {
    for (const p of done.reverse()) {
      try {
        if (p.before === null) unlinkSync(p.abs);
        else writeFileSync(p.abs, p.before);
      } catch {
        rollbackFailures.push(p.abs);
      }
    }
    for (const t of temps) {
      try {
        unlinkSync(t);
      } catch {
        // already renamed, or never written
      }
    }
    for (const d of createdDirs.reverse()) {
      try {
        rmdirSync(d);
      } catch {
        // not empty or already gone
      }
    }
    const e = err as Error;
    throw Object.assign(new Error(e.message), { rollbackFailures });
  }
  return { rollbackFailures };
}
