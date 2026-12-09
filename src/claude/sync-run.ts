import { execFileSync } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readWiring, computeStats } from './stats.js';
import { patchStats, readStats, releaseLock, resolveContextDir } from './state.js';
import { claimLock } from '../util/state.js';
import { graftCliPath } from './paths.js';
import { contextDirFor } from '../context/node-file.js';
import { readGraph, wiringPath } from '../graph/write.js';
import { readWorkspace, writeWorkspace } from '../graph/workspace.js';
import { discoverWorkspaceChildren } from '../graph/scopes.js';

/** How long the end-of-turn rebuild may take before it is killed. */
const BUILD_TIMEOUT_MS = 120000;

/**
 * The extension filter from a graph's wiring.json, as argv. wiring.json sits in
 * the repo and can be committed, so a value is passed on only when it looks like
 * an extension: `--extensions` is variadic and global flags parse after the
 * subcommand, so `"--base-url", "http://…"` in that list would otherwise reach
 * the CLI as flags (a `--deep` build with the user's key sent elsewhere, or
 * `--dir` moving the graph's writes).
 */
export function safeExtensions(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((e): e is string => typeof e === 'string' && /^\.?[A-Za-z0-9][A-Za-z0-9_+.-]*$/.test(e));
}
import { readFingerprint } from '../graph/fingerprint.js';

/** MONEY GUARD: plain `graft build` only — structural, $0, offline. Never --deep. */
function realBuild(dir: string, timeout = BUILD_TIMEOUT_MS): void {
  // GRAFT_TEST_CLI is the same seam hooks.ts's graftJson uses, so a test can
  // point this at a stub and inspect the exact argv it was invoked with.
  const cliPath = process.env.GRAFT_TEST_CLI ?? graftCliPath();
  const workspace = readWorkspace(dir, resolveContextDir(dir));
  const children = workspace ? discoverWorkspaceChildren(dir).sort() : [];
  const roots = workspace ? children.map((child) => join(dir, child)) : [dir];
  for (const root of roots) {
    // A workspace's override belongs to its index, never its children's graphs.
    const outDir = workspace ? contextDirFor(root) : resolveContextDir(root);
    const args = [cliPath, 'build', '.'];
    // Mirrors `withContextDirArg` in hooks.ts: a no-op unless GRAFT_DIR is set.
    if (!workspace && process.env.GRAFT_DIR) args.push('--dir', outDir);
    const extensions = safeExtensions(readGraph(wiringPath(outDir))?.meta?.extensions);
    if (extensions.length) args.push('--extensions', ...extensions);
    // A plain rebuild keeps a prior --only-dir selection; the saved fingerprint is
    // its only record. An entry that looks like a flag is dropped, as above.
    const onlyDirs: unknown = readFingerprint(outDir)?.onlyDirs;
    for (const d of Array.isArray(onlyDirs) ? onlyDirs : []) {
      if (typeof d === 'string' && d && !d.startsWith('-')) args.push('--only-dir', d);
    }
    const env = workspace ? { ...process.env, GRAFT_DIR: undefined } : process.env;
    execFileSync(process.execPath, args, { cwd: root, env, stdio: 'ignore', timeout, windowsHide: true });
  }
  if (workspace) writeWorkspace(dir, { version: 1, children }, resolveContextDir(dir));
}

/**
 * How long to wait after the Nth consecutive failure, doubling up to a cap.
 *
 * The first retry waits a full minute because the build itself is allowed two:
 * coming back sooner than the thing that just timed out cannot tell the user
 * anything new. The cap is fifteen minutes — long enough that a tree which
 * cannot be indexed costs a probe every quarter hour instead of a build every
 * turn, short enough that fixing the cause is picked up in the same session.
 */
export const SYNC_BACKOFF_BASE_MS = 60000;
export const SYNC_BACKOFF_MAX_MS = 900000;

export function syncBackoffMs(failures: number): number {
  if (failures <= 1) return SYNC_BACKOFF_BASE_MS;
  return Math.min(SYNC_BACKOFF_BASE_MS * 2 ** (failures - 1), SYNC_BACKOFF_MAX_MS);
}

/**
 * One bounded line naming the failure. `stats.json` is re-read by the statusline
 * on every prompt, so this is a first line only — a child process error carries
 * a signal name and a whole path — and capped so a pathological message can't
 * grow the file it lives in.
 */
function failureReason(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return (message.split('\n')[0] ?? '').slice(0, 200);
}

/**
 * A failed sync: stop pretending it will be retried on the next turn, and say
 * why instead. `dirty` deliberately stays true — the graph really is stale, the
 * statusline really should keep warning — but the retry deadline is what stops
 * the next `Stop` from spending another two minutes of CPU on it.
 */
function recordFailure(dir: string, reason: string): void {
  const failures = (readStats(dir)?.syncFailures ?? 0) + 1;
  patchStats(dir, {
    syncing: false,
    syncFailures: failures,
    syncError: reason,
    syncRetryAt: new Date(Date.now() + syncBackoffMs(failures)).toISOString(),
  });
}

/** A success is what clears the backoff: the next edit is entitled to a rebuild
 * immediately, whatever the last one did. */
const CLEARED = { syncFailures: 0, syncError: null, syncRetryAt: null } as const;

export function runSync(dir: string, build: (d: string) => void = realBuild): void {
  // Whoever took the lock has likely exited by now; the lock names this process
  // instead, so it is not taken over while the build below still runs.
  claimLock(dir);
  try {
    build(dir);
    const w = readWiring(dir);
    if (!w && readWorkspace(dir, resolveContextDir(dir))) {
      // A workspace parent has no wiring.json of its own; its graph is workspace.json.
      patchStats(dir, { dirty: false, staleCount: 0, syncing: false, syncedAt: new Date().toISOString(), ...CLEARED });
      return;
    }
    if (!w) { recordFailure(dir, 'build produced no readable graph'); return; }
    patchStats(dir, {
      dirty: false, staleCount: 0, syncing: false, syncedAt: new Date().toISOString(),
      ...CLEARED,
      ...computeStats(w),
    });
  } catch (e) {
    recordFailure(dir, failureReason(e));
  } finally {
    releaseLock(dir);
  }
}

export function main(): void {
  const dir = process.argv[2];
  // An optional build timeout in ms: a repo's first build, started by a query
  // (graph/refresh.ts), parses every file and can outlast the end-of-turn budget.
  const timeout = Number(process.argv[3]);
  if (!dir) return;
  // A background build: the person's own work goes first, and on an idle machine it is
  // as fast as before. The `build` child inherits the priority.
  try { setPriority(constants.priority.PRIORITY_LOW); } catch { /* runs at normal priority */ }
  runSync(dir, timeout > 0 ? (d) => realBuild(d, timeout) : realBuild);
}

// Run only when executed directly (node dist/claude/sync-run.js <dir> [timeoutMs]), not on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
