import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface LiveLock {
  path: string;
  release: () => void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // ESRCH = no such process; EPERM = exists but not ours.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Single-instance lock for LIVE mode. Writes { pid, startedAt } with
 * O_CREAT|O_EXCL; replaces the lock only when the recorded PID is dead.
 * Throws if another live instance holds the lock.
 */
export function acquireLiveLock(lockPath: string): LiveLock {
  mkdirSync(dirname(lockPath), { recursive: true });

  const tryAcquire = (): boolean => {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  };

  if (!tryAcquire()) {
    // Inspect the existing lock: stale (dead PID) -> replace, else refuse.
    let stale = false;
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
      if (typeof raw.pid === "number" && raw.pid !== process.pid && !pidAlive(raw.pid)) {
        stale = true;
      }
    } catch {
      stale = true; // unreadable/corrupt lock file
    }
    if (!stale) {
      const held = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
      throw new Error(
        `Another live instance holds ${lockPath} (${held.slice(0, 120)}) — refusing to start.`,
      );
    }
    rmSync(lockPath, { force: true });
    if (!tryAcquire()) {
      throw new Error(`Failed to acquire live lock at ${lockPath} after stale cleanup.`);
    }
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      rmSync(lockPath, { force: true });
    } catch {
      /* best effort */
    }
  };
  process.on("exit", release);
  process.on("SIGINT", () => {
    release();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    release();
    process.exit(143);
  });

  return { path: lockPath, release };
}
