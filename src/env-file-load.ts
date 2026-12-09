/**
 * Side-effect import for the CLI entry: loads the allowlisted `.env` settings
 * before any other module reads `process.env`. See env-file.ts.
 */
import { loadEnvFile } from "./env-file.js";

loadEnvFile();
