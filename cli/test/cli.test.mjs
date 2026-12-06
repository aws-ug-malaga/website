// End-to-end: the real CLI binary against the API router served in-process with an in-memory store.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "../src/main.mjs";
import { handle } from "../../infra/lambda/api/app.mjs";
import { MemoryStore } from "../../infra/lambda/api/store.mjs";
import { hash, randomInt, tokenMatches } from "../../infra/lambda/api/deps.mjs";

const run = promisify(execFile);
const BIN = new URL("../bin/awsugm.mjs", import.meta.url).pathname;
const FEED = {
  updatedAt: "2026-12-06T05:00:00.000Z", group: { name: "AWS User Group - Málaga" }, stats: { members: 582, meetups: 7, attendees: 287 },
  upcoming: [{ id: "900", title: "AWS Málaga #6", url: "https://example.org/900", start: "2027-01-21T18:30:00+01:00", venue: { name: "Polo Digital" }, going: 12, excerpt: "Step Functions", description: "Step Functions en producción." }],
  past: [{ id: "800", title: "Seguridad en Bedrock AgentCore", url: "https://example.org/800", start: "2026-10-01T18:00:00+02:00", venue: { name: "Polo Digital" }, excerpt: "Agentes", description: "Agentes seguros." }],
};
let server, api;
const seen = [];
before(async () => {
  const store = new MemoryStore();
  server = createServer(async (req, res) => {
    let raw = ""; for await (const ch of req) raw += ch;
    const url = new URL(req.url, "http://x");
    seen.push({ path: url.pathname, auth: Boolean(req.headers.authorization) });
    const out = await handle({ method: req.method, path: url.pathname, headers: req.headers, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : {} },
      { store, feed: async () => FEED, isAdmin: async (t) => tokenMatches(t, "s3cret"), now: () => new Date(), randomInt, hash });
    res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => server.close());

const dirs = {};
const cli = async (who, ...args) => {
  dirs[who] ??= mkdtempSync(join(tmpdir(), `awsugm-${who}-`));
  try {
    const r = await run(process.execPath, [BIN, ...args], { env: { ...process.env, AWSUGM_API: api, AWSUGM_CONFIG_DIR: dirs[who], NO_COLOR: "1", LANG: "es_ES.UTF-8" } });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) { return { code: e.code, out: e.stdout, err: e.stderr }; }
};
const json = async (who, ...args) => JSON.parse((await cli(who, ...args, "--json")).out);

test("parseArgs", () => {
  assert.deepEqual(parseArgs(["ask", "--name", "Ana", "hola", "mundo"]), { args: ["ask", "hola", "mundo"], flags: { name: "Ana" } });
  assert.deepEqual(parseArgs(["events", "--past", "--json"]).flags, { past: true, json: true });
  assert.deepEqual(parseArgs(["admin", "draw", "--count=3"]).flags, { count: "3" });
});

test("public commands", async () => {
  const home = await cli("a");
  assert.equal(home.code, 0);
  assert.match(home.out, /Próximo meetup/);
  assert.match(home.out, /AWS Málaga #6/);
  assert.equal((await json("a", "events", "--past")).events[0].id, "800");
  assert.match((await cli("a", "event", "800")).out, /Agentes seguros/);
  assert.equal((await json("a", "search", "agentcore")).results[0].id, "800");
  assert.match((await cli("a", "stats")).out, /582/);
  assert.equal((await cli("a", "nope")).code, 1);
});

test("live session from organiser and attendees", async () => {
  assert.equal((await cli("org", "admin", "token", "wrong")).code, 1);
  assert.equal((await cli("org", "admin", "token", "s3cret")).code, 0);
  const { code } = await json("org", "admin", "start", "AWS Málaga #6", "--hours", "2");
  assert.match(code, /^[A-Z2-9]{6}$/);

  assert.equal((await cli("a", "ask", "¿antes de unirme?")).code, 1, "ask needs a joined session");
  assert.equal((await cli("a", "join", code.toLowerCase(), "--name", "Ana")).code, 0);
  await cli("b", "join", code);
  const q = await json("b", "ask", "¿Express o Standard?");
  const vote = await json("a", "vote", q.id.slice(-4));
  assert.equal(vote.votes, 1);
  assert.equal((await json("a", "vote", q.id.slice(-4))).alreadyVoted, true);

  assert.equal((await cli("b", "raffle")).code, 1, "raffle without a name");
  assert.equal((await json("a", "raffle")).joined, true, "uses the name saved at join");
  await cli("b", "raffle", "--name", "Luis");
  const draw = await json("org", "admin", "draw", "--count", "5");
  assert.deepEqual(draw.winners.sort(), ["Ana", "Luis"]);

  await cli("org", "admin", "hide", q.id.slice(-4));
  assert.equal((await json("a", "questions")).questions.length, 0);
  assert.equal((await json("org", "admin", "questions")).questions.length, 1);

  await cli("org", "admin", "close");
  const late = await cli("b", "ask", "¿tarde?");
  assert.equal(late.code, 1);
  assert.match(late.err, /closed/);
});

test("talk proposals", async () => {
  const r = await json("a", "propose", "--title", "Migrando a ECS", "--abstract", "Tres años de contenedores en producción.", "--contact", "@ana", "--format", "lightning");
  assert.equal(r.received, true);
  const listed = (await json("org", "admin", "proposals")).proposals[0];
  assert.deepEqual([listed.format, listed.source], ["lightning", "cli"]);
});

test("organiser token is only sent to admin and question routes", () => {
  const leaked = seen.filter((s) => s.auth && !s.path.startsWith("/v1/admin") && !/\/questions$/.test(s.path));
  assert.deepEqual(leaked, []);
});
