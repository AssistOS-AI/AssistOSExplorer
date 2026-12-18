export const TERMINAL_DESCRIPTOR_LIMIT = 128 * 1024;
export const DATA_DIR = '/root';
export const ROBOTS_DIR = '/robots';
export const TOOL_CACHE_DIR = '/root/tool-cache';
export const TOOL_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
// An interactive session (Terminal, GUI) rechecks the coding agents when their last check is older than this, so a
// reopened session starts the current release; the bound keeps rapid reopening off the registries' rate limits.
export const TOOL_SESSION_CHECK_MS = 5 * 60 * 1000;
// A preparation that fell back to the last valid generation (registry unreachable, install failed) is retried after
// this, not after the full refresh interval.
export const TOOL_FALLBACK_RETRY_MS = 5 * 60 * 1000;
// While the service runs, superseded tool generations are collected this often, once they have been unreferenced for the grace
// period. The grace must exceed the time any caller needs from receiving a generation's path to starting its process.
export const TOOL_COLLECTION_INTERVAL_MS = 30 * 60 * 1000;
export const TOOL_COLLECTION_GRACE_MS = 60 * 60 * 1000;
// Installing a coding agent (OpenCode is about 1.3 GB on x64) is refused below this much free space on the tool-cache
// filesystem (ToolCache._requireInstallSpace); reusing a usable generation never checks. It never applies to a single home:
// each home's step sizes its own need (opencode-home-migration.mjs).
export const OPENCODE_MIGRATION_MIN_FREE_BYTES = 5 * 1024 ** 3;
export const MAX_ACTIVE_GUI_ROBOTS = 8;
export const BROWSER_IMAGE = 'docker.io/assistos/roboteam-browser:runtime';
export const DESKTOP_IMAGE = 'docker.io/assistos/roboteam-desktop:runtime';
export const PUBLIC_BASE_PATH = '/base-agent-additional-server/roboWorkAgent/3001/';
export const TIMEZONE = 'UTC';
