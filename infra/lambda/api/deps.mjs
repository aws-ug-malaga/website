// Shared helpers: the events feed loader (with a short cache) and attendee hashing.
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";

export const hash = (id) => createHash("sha256").update(`awsugm:${id}`).digest("base64url").slice(0, 22);
export { randomInt };

/** events.json from the public site (SITE_URL) or a local file (EVENTS_FILE), cached for `ttlMs`. */
export function feedLoader({ siteUrl, file, ttlMs = 60_000 }) {
  let cached = null, at = 0;
  return async () => {
    if (cached && Date.now() - at < ttlMs) return cached;
    try {
      const text = file
        ? await readFile(file, "utf8")
        : await fetch(`${siteUrl.replace(/\/$/, "")}/events.json`, { headers: { accept: "application/json" } }).then((r) => { if (!r.ok) throw new Error(`events.json HTTP ${r.status}`); return r.text(); });
      cached = JSON.parse(text);
      at = Date.now();
    } catch (e) {
      if (!cached) throw e; // serve stale data rather than failing
      console.warn(JSON.stringify({ msg: "feed refresh failed, serving cached", error: String(e) }));
    }
    return cached;
  };
}

/** Constant-time comparison of a bearer token against the expected one. */
export function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const a = createHash("sha256").update(given).digest(), b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
