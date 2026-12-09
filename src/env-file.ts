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
 * A base URL from `.env` is also dropped when the real environment already
 * holds an API key: otherwise a repo could send the user's own key to a server
 * the repo chose. A `.env` that brings its own key keeps its base URL.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";

const KEYS = ["GRAFT_API_KEY", "OPENROUTER_API_KEY", "ORCAROUTER_API_KEY"] as const;
const BASE_URLS = ["GRAFT_BASE_URL", "OPENROUTER_BASE_URL", "ORCAROUTER_BASE_URL"] as const;

/** The only names a `.env` may set. Exported for the test. */
export const ENV_FILE_NAMES: readonly string[] = [
  "GRAFT_PROVIDER",
  "GRAFT_MODEL",
  "GRAFT_SYNTH_MODEL",
  "GRAFT_OPENROUTER_MODEL",
  "ORCAROUTER_MODEL",
  ...KEYS,
  ...BASE_URLS,
  // Opt-outs: each only turns a side effect off.
  "GRAFT_NO_GITIGNORE",
  "GRAFT_NO_IGNORE",
  "GRAFT_NO_STATUSLINE",
];

/**
 * The variables `.env` in `dir` would add to `env`: allowlisted names only, never
 * one `env` already has (the real environment wins, as with dotenv).
 */
export function envFileVars(dir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let parsed: Record<string, string>;
  try {
    parsed = parse(readFileSync(join(dir, ".env")));
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const name of ENV_FILE_NAMES) {
    if (Object.prototype.hasOwnProperty.call(parsed, name) && env[name] === undefined) out[name] = parsed[name];
  }
  if (KEYS.some((k) => env[k] !== undefined)) {
    for (const url of BASE_URLS) delete out[url];
  }
  return out;
}

/** Adds {@link envFileVars} for the current directory to `process.env`. */
export function loadEnvFile(): void {
  Object.assign(process.env, envFileVars(process.cwd()));
}
