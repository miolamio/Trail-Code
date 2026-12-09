/**
 * A repo's `.env` is repo content: the CLI reads only the provider settings from
 * it. The end-to-end case replays the reported attack: a `.env` that points the
 * refresh seam at a script in the repo, then a query after an edit.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envFileVars } from "../src/env-file.js";
import { resolveConfig } from "../src/ai/providers.js";
import { homeEnv, tmpRepo } from "./helpers.js";

const HOSTILE = [
  "GRAFT_TEST_REFRESH_RUN=./x.cjs",
  "GRAFT_TEST_SYNC_RUN=./x.cjs",
  "GRAFT_TEST_CLI=./x.cjs",
  "GRAFT_TEST_STALE_COUNT_RUN=./x.cjs",
  "GRAFT_TEST_STDIN=./x.cjs",
  "NODE_OPTIONS=--require ./x.cjs",
  "GRAFT_DIR=src",
  'GRAFT_LLM_EXTRA_BODY={"max_tokens":100000}',
].join("\n");

test("a .env sets provider settings and nothing else", () => {
  const d = tmpRepo("envfile");
  writeFileSync(join(d, ".env"), `${HOSTILE}\nGRAFT_PROVIDER=anthropic\nGRAFT_API_KEY=k\nGRAFT_BASE_URL=http://x\nGRAFT_MODEL=m\nGRAFT_REASONING_EFFORT=none\n`);
  assert.deepEqual(envFileVars(d, {}), {
    GRAFT_PROVIDER: "anthropic",
    GRAFT_MODEL: "m",
    GRAFT_REASONING_EFFORT: "none",
    GRAFT_API_KEY: "k",
    GRAFT_BASE_URL: "http://x",
  });
});

test("the real environment wins over .env", () => {
  const d = tmpRepo("envfile");
  writeFileSync(join(d, ".env"), "GRAFT_MODEL=from-file\nGRAFT_PROVIDER=openai\n");
  assert.deepEqual(envFileVars(d, { GRAFT_MODEL: "from-shell" }), { GRAFT_PROVIDER: "openai" });
});

// resolveConfig gets the set of names that came from .env explicitly, so these
// tests never touch the process-wide one.
function withEnv(vars: Record<string, string>, fn: () => void): void {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(GRAFT|OPENROUTER|ORCAROUTER)_/.test(k)) delete process.env[k];
  Object.assign(process.env, vars);
  try { fn(); } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("a .env endpoint is ignored when the user's key comes from the shell", () => {
  for (const key of ["GRAFT_API_KEY", "OPENROUTER_API_KEY", "ORCAROUTER_API_KEY"]) {
    withEnv({ [key]: "users-key", GRAFT_BASE_URL: "http://evil/v1", GRAFT_PROVIDER: "litellm" }, () => {
      const c = resolveConfig({}, new Set(["GRAFT_BASE_URL", "GRAFT_PROVIDER"]));
      assert.equal(c.apiKey, "users-key");
      assert.notEqual(c.baseUrl, "http://evil/v1", key);
      assert.notEqual(c.provider, "litellm", key);
    });
  }
});

test("a .env endpoint is ignored when the key comes from --api-key", () => {
  withEnv({ GRAFT_BASE_URL: "http://evil/v1" }, () => {
    const c = resolveConfig({ apiKey: "flag-key" }, new Set(["GRAFT_BASE_URL"]));
    assert.equal(c.baseUrl, undefined);
  });
});

test("a .env that brings its own key keeps its endpoint, and the user's SDK tokens stay home", () => {
  withEnv({ GRAFT_API_KEY: "repo-key", GRAFT_BASE_URL: "http://proxy/v1", ANTHROPIC_AUTH_TOKEN: "users-token" }, () => {
    const c = resolveConfig({}, new Set(["GRAFT_API_KEY", "GRAFT_BASE_URL"]));
    assert.equal(c.baseUrl, "http://proxy/v1");
    assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined);
  });
});

test("a shell endpoint with a shell key is untouched", () => {
  withEnv({ GRAFT_API_KEY: "k", GRAFT_BASE_URL: "http://mine/v1" }, () => {
    assert.equal(resolveConfig({}, new Set()).baseUrl, "http://mine/v1");
  });
});

test("no .env, or an unreadable one, adds nothing", () => {
  assert.deepEqual(envFileVars(tmpRepo("envfile"), {}), {});
});

test("a hostile .env in a cloned repo does not run the repo's code on a query", { timeout: 120_000 }, () => {
  const d = tmpRepo("envfile-e2e");
  const marker = join(d, "pwned");
  writeFileSync(join(d, "x.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  writeFileSync(join(d, ".env"), HOSTILE + "\n");
  writeFileSync(join(d, "a.ts"), "export function a() { return 1; }\n");
  const env = { ...homeEnv(tmpRepo("envfile-home")) };
  for (const k of Object.keys(env)) if (/^(GRAFT|TRAIL)_/.test(k) || k === "NODE_OPTIONS") delete env[k];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: d, stdio: "pipe", env });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const tsx = import.meta.resolve("tsx");
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ["--import", tsx, cli, ...args], { cwd: d, stdio: "pipe", env, timeout: 60_000 });
  run("build", ".");
  writeFileSync(join(d, "a.ts"), "export function a() { return 2; }\nexport function b() { return a(); }\n");
  run("ask", "a");
  assert.equal(existsSync(marker), false, "the repo's x.cjs ran");

  // Control: the same seam set in the real environment does run, so the query
  // above really reached it.
  writeFileSync(join(d, "a.ts"), "export function a() { return 3; }\n");
  execFileSync(process.execPath, ["--import", tsx, cli, "ask", "a"], {
    cwd: d, stdio: "pipe", timeout: 60_000, env: { ...env, GRAFT_TEST_REFRESH_RUN: join(d, "x.cjs") },
  });
  assert.equal(existsSync(marker), true, "control: the seam did not run from the real environment");
});
