// Local API for trying the CLI without AWS: in-memory store, admin token "dev".
// Usage: node infra/lambda/api/dev-server.mjs [port]
//   EVENTS_FILE=site/events.json  (default: the live site's events.json via SITE_URL)
import { createServer } from "node:http";
import { handle } from "./app.mjs";
import { MemoryStore } from "./store.mjs";
import { feedLoader, hash, randomInt, tokenMatches } from "./deps.mjs";

const port = Number(process.argv[2] ?? process.env.PORT ?? 8787);
const store = new MemoryStore();
const feed = feedLoader({ siteUrl: process.env.SITE_URL ?? "https://d3vlo92j3y9mzv.cloudfront.net", file: process.env.EVENTS_FILE });
const ADMIN = process.env.ADMIN_TOKEN ?? "dev";

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  try {
    const out = await handle(
      { method: req.method, path: url.pathname, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), String(v)])), query: Object.fromEntries(url.searchParams), body },
      { store, feed, isAdmin: async (t) => tokenMatches(t, ADMIN), now: () => new Date(), randomInt, hash, notify: async (p) => console.log("[proposal]", p.title) },
    );
    res.writeHead(out.status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(out.body));
  } catch (e) {
    console.error(e);
    res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "internal" }));
  }
}).listen(port, "127.0.0.1", () => console.log(`awsugm dev API on http://127.0.0.1:${port}/v1 (admin token: ${ADMIN})`));
