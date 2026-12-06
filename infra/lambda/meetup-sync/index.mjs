// Hourly (and after each deploy): refresh events.json and event photos in the site bucket.
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { buildFeed } from "./feed.mjs";

const s3 = new S3Client({});
const BUCKET = process.env.BUCKET;
const GROUP = process.env.GROUP_URLNAME ?? "aws-user-group-malaga";

const exists = async (Key) => {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key }));
    return true;
  } catch (e) {
    if (e?.$metadata?.httpStatusCode === 404 || e?.name === "NotFound") return false;
    throw e;
  }
};

export const handler = async () => {
  const { feed, images } = await buildFeed({ group: GROUP });

  // Photos never change for an event: copy each once.
  let copied = 0;
  for (const { key, url } of images) {
    if (await exists(key)) continue;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: "image/jpeg", CacheControl: "public, max-age=31536000, immutable" }));
      copied++;
    } catch (e) {
      console.warn(JSON.stringify({ msg: "photo copy failed", key, error: String(e) }));
      for (const list of [feed.upcoming, feed.past]) for (const ev of list) if (ev.image === key) ev.image = null;
    }
  }

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: "events.json",
    Body: JSON.stringify(feed),
    ContentType: "application/json; charset=utf-8",
    CacheControl: "public, max-age=300",
  }));

  const summary = { upcoming: feed.upcoming.length, past: feed.past.length, members: feed.stats.members, photosCopied: copied };
  console.log(JSON.stringify({ msg: "events.json updated", ...summary }));
  return summary;
};
