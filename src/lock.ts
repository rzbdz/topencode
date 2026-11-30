/**
 * Cross-process mutex for the rare operations that must not interleave: creating
 * the tmux session, and creating a tab.
 *
 * This used to be `tmux wait-for -L/-U`, which is not a mutex you can bet the UI
 * on: the lock lives in the tmux server and is *not* released when the process
 * holding it dies. One killed `tclaude` therefore left `tclaude-boot` locked
 * forever, and every later click in the dashboard blocked on it — the UI looked
 * alive but did nothing, with no error anywhere.
 *
 * A lockfile is better on both counts: the kernel has no say in releasing it
 * either, but we can *tell* when the holder is gone (its pid no longer exists)
 * or has been stuck for too long, and break the lock then. Waiting is bounded,
 * so a wedged lock surfaces as a readable error instead of a hang for ever.
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "./mask.ts";

/** A lock older than this is treated as abandoned even if its pid still exists. */
const STALE_MS = 60_000;
const POLL_MS = 50;

export class LockTimeout extends Error {
  constructor(name: string, waitedMs: number) {
    const secs = Math.max(1, Math.round(waitedMs / 1000));
    const who = name.replace(/-[^-]+$/, "");
    super(
      `timed out after ${secs}s waiting for the "${name}" lock ` +
        `(${join(stateDir(), "locks", `${name}.lock`)}). Another ${who} process ` +
        `is probably stuck; remove that file if you are sure none is running.`,
    );
    this.name = "LockTimeout";
  }
}

function lockPath(name: string): string {
  return join(stateDir(), "locks", `${name}.lock`);
}

interface Owner {
  pid: number;
  at: number;
}

function readOwner(path: string): Owner | null {
  try {
    const [pid, at] = readFileSync(path, "utf8").trim().split(/\s+/);
    const p = Number(pid);
    const t = Number(at);
    if (!Number.isFinite(p) || p <= 0) return null;
    return { pid: p, at: Number.isFinite(t) ? t : 0 };
  } catch {
    return null;
  }
}

/**
 * Is the process that took the lock still running? `EPERM` means it exists but
 * belongs to someone else — still alive, so the lock is still held.
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStale(owner: Owner, now: number): boolean {
  if (owner.pid === process.pid) return false;
  return now - owner.at > STALE_MS || !isAlive(owner.pid);
}

/** Try once to take the lock. Returns true when this process now owns it. */
function tryAcquire(path: string): boolean {
  try {
    writeFileSync(path, `${process.pid} ${Date.now()}\n`, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const owner = readOwner(path);
  if (!owner) {
    // Unreadable or half-written: either way nobody can be holding it usefully.
    return breakLock(path);
  }
  if (!isStale(owner, Date.now())) return false;
  return breakLock(path);
}

/**
 * Remove an abandoned lock. The rename is what makes this safe: only one
 * contender can move the file away, so two processes cannot both decide they
 * broke the same stale lock and then both create their own.
 */
function breakLock(path: string): boolean {
  const moved = `${path}.stale.${process.pid}.${Date.now()}`;
  try {
    renameSync(path, moved);
  } catch {
    // Someone else broke it first; just report "not yet mine" and retry.
    return false;
  }
  try {
    unlinkSync(moved);
  } catch {}
  return false;
}

function release(path: string): void {
  // Only ever delete our own lock: a stale-breaker may have handed it to another
  // process while this one was mid-operation.
  const owner = readOwner(path);
  if (!owner || owner.pid !== process.pid) return;
  try {
    unlinkSync(path);
  } catch {}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn` while holding the named lock, waiting at most `waitMs` for it.
 * Throws {@link LockTimeout} rather than blocking indefinitely.
 */
export async function withLock<T>(
  name: string,
  fn: () => Promise<T>,
  waitMs = 15_000,
): Promise<T> {
  const path = lockPath(name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquire(path)) break;
    if (Date.now() >= deadline) throw new LockTimeout(name, waitMs);
    await sleep(POLL_MS);
  }
  try {
    return await fn();
  } finally {
    release(path);
  }
}
