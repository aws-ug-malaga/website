// Local preview: writes site/events.json and site/events/img/* from Meetup, exactly as the Lambda would.
// Usage: node infra/scripts/sync-local.mjs   (both outputs are gitignored)
import { mkdir, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildFeed } from "../lambda/meetup-sync/feed.mjs";

const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../site");
const { feed, images } = await buildFeed({ group: process.env.GROUP_URLNAME ?? "aws-user-group-malaga" });
for (const { key, url } of images) {
  const file = path.join(site, key);
  try { await access(file); continue; } catch {}
  const res = await fetch(url);
  if (!res.ok) { console.warn("photo failed", url, res.status); continue; }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}
await writeFile(path.join(site, "events.json"), JSON.stringify(feed, null, 2));
console.log(`events.json: ${feed.upcoming.length} upcoming, ${feed.past.length} past, ${feed.stats.members} members`);
