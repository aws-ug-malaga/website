// ~/.config/awsugm/config.json (0600): API url override, anonymous attendee id, name, language, current live code, organiser token.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Until api.awsugmalaga.es exists; override with AWSUGM_API or `awsugm config api <url>`.
export const DEFAULT_API = "https://22kre80udc.execute-api.us-east-1.amazonaws.com/v1";

export function configDir() {
  return process.env.AWSUGM_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "awsugm");
}
const file = () => join(configDir(), "config.json");

export function load() {
  try { return existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {}; } catch { return {}; }
}

export function save(cfg) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(file(), 0o600); } catch { /* windows */ }
}

/** Anonymous per-install id; the API only ever stores a hash of it. */
export function attendeeId(cfg) {
  if (!cfg.attendeeId) { cfg.attendeeId = randomBytes(18).toString("base64url"); save(cfg); }
  return cfg.attendeeId;
}

export const apiUrl = (cfg) => (process.env.AWSUGM_API || cfg.api || DEFAULT_API).replace(/\/+$/, "");
export const configPath = file;
