/**
 * Runs the test suite without depending on shell glob expansion.
 *
 * `node --test test/*.test.ts` needs the *shell* to expand that glob, and on
 * Windows nothing does: npm runs scripts through `cmd.exe` regardless of the
 * shell that invoked npm, and Node's `--test` only accepts glob patterns itself
 * from Node 21 (this package supports >=20). The literal pattern reaches Node as
 * a filename and it exits with `Could not find '…\test\*.test.ts'` — so the
 * Windows CI leg reported failure while actually running zero tests.
 *
 * Enumerating the files here instead means `npm test` behaves identically in
 * cmd.exe, PowerShell, bash and CI, on any supported Node.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(repoRoot, "test");

// Sorted so a failure is reported in the same order on every platform and run.
const files = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => join(testDir, f));

if (files.length === 0) {
  console.error(`✗ no test files found in ${testDir}`);
  process.exit(1);
}

// Several tests `git init` a scratch repo and `git commit` into it to exercise the
// incremental/submodule/ingest git paths. Those commits inherit the developer's
// global git config — so a contributor who signs commits (gpg, or gitsign, whose
// x509 flow opens a browser for OIDC on EVERY commit) gets a signing storm from a
// run that has nothing to do with their identity. Inject config via GIT_CONFIG_*
// (git merges these over the user's config for this process tree only) so test
// commits never sign, without touching anyone's global settings.
const gitEnv = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "tag.gpgsign", GIT_CONFIG_VALUE_1: "false",
};

// Node runs one process per test file, `availableParallelism() - 1` at a time, and
// each starts tsx — enough to pin every core of a shared dev box for minutes.
// GRAFT_TEST_CONCURRENCY caps that; unset keeps Node's default (CI is unchanged).
// A bad value stops the run rather than silently falling back to all cores.
const concurrencyArgs = [];
const rawConcurrency = process.env.GRAFT_TEST_CONCURRENCY;
if (rawConcurrency !== undefined && rawConcurrency !== "") {
  if (!/^[1-9]\d*$/.test(rawConcurrency)) {
    console.error(`✗ GRAFT_TEST_CONCURRENCY must be a positive integer, got '${rawConcurrency}'`);
    process.exit(1);
  }
  concurrencyArgs.push(`--test-concurrency=${rawConcurrency}`);
}

// Tests make thousands of scratch repos and homes under the temp folder and
// don't all remove them: a day of runs left over 50,000 folders (6 GB). Give the
// run its own temp folder and remove it at the end, whatever the outcome.
const runTmp = mkdtempSync(join(tmpdir(), "trail-test-run-"));
const tmpEnv = { TMPDIR: runTmp, TEMP: runTmp, TMP: runTmp };

// The whole run gets a throwaway home. `graft init` writes outside the repo — hooks
// and a helper under ~/.claude, ~/.claude.json, ~/.codex's hooks.json and
// config.toml — and first retracts every agent it wasn't asked to wire. So a test
// that spawns the CLI, or calls runInit/runRetract, without its own `home` rewired
// the developer's real agents: one run of this suite removed Codex's graft MCP
// server and hooks from ~/.codex. `homedir()` reads HOME on posix and USERPROFILE on
// Windows, so both point here; CLAUDE_CONFIG_DIR, CODEX_HOME and TRAIL_HOME would
// route writes around it, so they are dropped. The scratch home carries its own
// ~/.gitconfig identity — as a file rather than in gitEnv, because GIT_CONFIG_*
// outranks the repo-level identity some tests set and assert on. It sits inside
// runTmp, so the cleanup below removes it too.
const home = join(runTmp, "home");
mkdirSync(home);
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = graft tests\n\temail = tests@graft.invalid\n");

// A graft repo moves to trail when a session opens on a machine with the trail
// command, so a contributor who has trail installed would see test repos move.
// Off for the run; the tests of the move turn it back on.
const env = { ...process.env, ...gitEnv, ...tmpEnv, HOME: home, USERPROFILE: home, GRAFT_NO_TRAIL_SWITCH: "1" };
delete env.CLAUDE_CONFIG_DIR;
delete env.CODEX_HOME;
delete env.TRAIL_HOME;
// No LLM keys either. A developer who exports one (OPENROUTER_API_KEY, say) made
// `--deep` tests run a real pass: the fixtures went to the provider, credit was
// spent, and the tests of the no-key fallback failed. CI has no keys, so this
// makes a local run match it. The SDKs read their own variables too.
for (const name of [
  "GRAFT_API_KEY", "GRAFT_BASE_URL", "GRAFT_PROVIDER", "GRAFT_MODEL", "GRAFT_SYNTH_MODEL",
  "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", "GRAFT_OPENROUTER_MODEL",
  "ORCAROUTER_API_KEY", "ORCAROUTER_BASE_URL", "ORCAROUTER_MODEL",
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
]) delete env[name];
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...concurrencyArgs, ...files], {
  cwd: repoRoot,
  stdio: "inherit",
  env,
});
try {
  rmSync(runTmp, { recursive: true, force: true });
} catch {
  /* best effort: a locked file on Windows must not fail the run */
}

if (result.error) {
  console.error(`✗ could not start the test runner: ${result.error.message}`);
  process.exit(1);
}
// A signal-killed run reports null status; treat anything non-zero as failure.
process.exit(result.status ?? 1);
