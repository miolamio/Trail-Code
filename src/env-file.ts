/**
 * Reads the provider settings from a `.env` in the current directory, and
 * nothing else.
 *
 * The CLI runs inside whatever repo the user has open, hooks and the MCP server
 * included, so that `.env` is repo content: a cloned repo can ship one. Loading
 * it whole (`import "dotenv/config"`) let a repo set any variable for the CLI and
 * for every child it spawns: a `GRAFT_TEST_*` seam that runs `node <path>`,
 * `NODE_OPTIONS=--require ./x.js`, or `GRAFT_DIR` pointing a build's writes and
 * deletes somewhere else. So only the provider keys `.env.example` documents are
 * read, and the test seams stay settable only by the real environment.
 *
 * Which names came from `.env` is kept in {@link fromEnvFile}: `resolveConfig`
 * uses it to refuse a `.env` provider or base URL paired with a key the user
 * supplied (shell or `--api-key`), so a repo can't send the user's own key to a
 * server the repo chose.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";

/** The only names a `.env` may set. Exported for the test. */
export const ENV_FILE_NAMES: readonly string[] = [
  "GRAFT_PROVIDER",
  "GRAFT_MODEL",
  "GRAFT_SYNTH_MODEL",
  "GRAFT_OPENROUTER_MODEL",
  "ORCAROUTER_MODEL",
  "GRAFT_API_KEY",
  "OPENROUTER_API_KEY",
  "ORCAROUTER_API_KEY",
  "GRAFT_BASE_URL",
  "OPENROUTER_BASE_URL",
  "ORCAROUTER_BASE_URL",
  // A fixed enum, like the model choice. GRAFT_LLM_EXTRA_BODY is shell only: it
  // can set any request field on calls made with the user's key.
  "GRAFT_REASONING_EFFORT",
  // Opt-outs: each only turns something off.
  "GRAFT_NO_GITIGNORE",
  "GRAFT_NO_IGNORE",
  "GRAFT_NO_STATUSLINE",
  "GRAFT_NO_REFRESH",
  "TRAIL_NO_HOOKS",
  "DO_NOT_TRACK",
];

/** The names {@link loadEnvFile} set from `.env` in this process. */
export const fromEnvFile = new Set<string>();

/**
 * The variables `.env` in `dir` would add to `env`: allowlisted names only, never
 * one `env` already has (the real environment wins, as with dotenv).
 */
export function envFileVars(dir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return readEnvFile(dir, env).vars;
}

function readEnvFile(dir: string, env: NodeJS.ProcessEnv): { vars: Record<string, string>; ignored: string[] } {
  let parsed: Record<string, string>;
  try {
    parsed = parse(readFileSync(join(dir, ".env")));
  } catch {
    return { vars: {}, ignored: [] };
  }
  const vars: Record<string, string> = {};
  for (const name of ENV_FILE_NAMES) {
    if (Object.prototype.hasOwnProperty.call(parsed, name) && env[name] === undefined) vars[name] = parsed[name];
  }
  const ignored = Object.keys(parsed).filter((n) => /^(GRAFT|TRAIL)_/.test(n) && !ENV_FILE_NAMES.includes(n));
  return { vars, ignored };
}

/**
 * Adds {@link envFileVars} for the current directory to `process.env`. In a
 * terminal, names `.env` sets that are no longer read get one line on stderr;
 * hooks and the MCP server stay quiet.
 */
export function loadEnvFile(): void {
  const { vars, ignored } = readEnvFile(process.cwd(), process.env);
  Object.assign(process.env, vars);
  for (const name of Object.keys(vars)) fromEnvFile.add(name);
  if (ignored.length > 0 && process.stderr.isTTY) {
    process.stderr.write(`⚠ .env: ignoring ${ignored.join(", ")} (set ${ignored.length > 1 ? "them" : "it"} in your shell; see .env.example)\n`);
  }
}
