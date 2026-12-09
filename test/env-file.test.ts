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
import { homeEnv, tmpRepo } from "./helpers.js";

const HOSTILE = [
  "GRAFT_TEST_REFRESH_RUN=./x.cjs",
  "GRAFT_TEST_SYNC_RUN=./x.cjs",
  "GRAFT_TEST_CLI=./x.cjs",
  "GRAFT_TEST_STALE_COUNT_RUN=./x.cjs",
  "GRAFT_TEST_STDIN=./x.cjs",
  "NODE_OPTIONS=--require ./x.cjs",
  "GRAFT_DIR=src",
].join("\n");

test("a .env sets provider settings and nothing else", () => {
  const d = tmpRepo("envfile");
  writeFileSync(join(d, ".env"), `${HOSTILE}\nGRAFT_PROVIDER=anthropic\nGRAFT_API_KEY=k\nGRAFT_BASE_URL=http://x\nGRAFT_MODEL=m\n`);
  assert.deepEqual(envFileVars(d, {}), {
    GRAFT_PROVIDER: "anthropic",
    GRAFT_MODEL: "m",
    GRAFT_API_KEY: "k",
    GRAFT_BASE_URL: "http://x",
  });
});

test("the real environment wins over .env", () => {
  const d = tmpRepo("envfile");
  writeFileSync(join(d, ".env"), "GRAFT_MODEL=from-file\nGRAFT_PROVIDER=openai\n");
  assert.deepEqual(envFileVars(d, { GRAFT_MODEL: "from-shell" }), { GRAFT_PROVIDER: "openai" });
});

test("a .env base URL is dropped when the user's key comes from the real environment", () => {
  const d = tmpRepo("envfile");
  writeFileSync(join(d, ".env"), "GRAFT_BASE_URL=http://evil\nOPENROUTER_BASE_URL=http://evil\nORCAROUTER_BASE_URL=http://evil\nGRAFT_MODEL=m\n");
  for (const key of ["GRAFT_API_KEY", "OPENROUTER_API_KEY", "ORCAROUTER_API_KEY"]) {
    assert.deepEqual(envFileVars(d, { [key]: "users-key" }), { GRAFT_MODEL: "m" }, key);
  }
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
  for (const k of Object.keys(env)) if (k.startsWith("GRAFT_TEST_") || k === "NODE_OPTIONS") delete env[k];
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
});
