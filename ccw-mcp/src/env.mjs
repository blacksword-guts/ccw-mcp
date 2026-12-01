// Side-effect module: loads ccw-mcp/.env before any other module reads process.env.
// Import it FIRST in an entry point (ES imports run in order). Safety keys (CCW_PLC_WRITE*) are never taken from it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "./config.mjs";

export const ENV_FILE = process.env.CCW_MCP_ENV_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
export const DOTENV = process.env.CCW_MCP_ENV_FILE === "" ? null : loadDotEnv(ENV_FILE);
