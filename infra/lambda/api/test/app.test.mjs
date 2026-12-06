import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, LIMITS } from "../app.mjs";
import { MemoryStore } from "../store.mjs";
import { hash, randomInt, tokenMatches } from "../deps.mjs";

const FEED = {
  updatedAt: "2026-12-06T05:00:00.000Z",
  group: { name: "AWS User Group - Málaga", members: 582 },
  stats: { members: 582, meetups: 2, attendees: 66 },
  upcoming: [{ id: "900", title: "AWS Málaga #6 · Step Functions en producción", url: "https://www.meetup.com/aws-user-group-malaga/events/900/", start: "2027-01-21T18:30:00+01:00", end: "2027-01-21T21:00:00+01:00", venue: { name: "Polo Digital" }, going: 12, excerpt: "Orquestación", description: "Orquestación de flujos con Step Functions y Lambda." }],
  past: [
    { id: "800", title: "Agentes con control: seguridad en Bedrock AgentCore", url: "https://www.meetup.com/aws-user-group-malaga/events/800/", start: "2026-10-01T18:00:00+02:00", venue: { name: "Polo Digital" }, going: 45, excerpt: "Seguridad de agentes", description: "Protegiendo agentes: introducción a la seguridad en Amazon Bedrock AgentCore." },
    { id: "700", title: "Construye con Kiro", url: "https://www.meetup.com/aws-user-group-malaga/events/700/", start: "2026-07-08T18:00:00+02:00", venue: { name: "Polo Digital" }, going: 21, excerpt: "Workshop", description: "Workshop práctico del IDE agéntico." },
  ],
};

function setup(at = "2027-01-21T19:00:00+01:00") {
  const store = new MemoryStore();
  let clock = new Date(at);
  const deps = { store, feed: async () => FEED, isAdmin: async (t) => tokenMatches(t, "secret"), now: () => clock, randomInt, hash };
  const call = (method, path, { body, query, attendee, admin } = {}) =>
    handle({ method, path, body, query, headers: { ...(attendee ? { "x-attendee-id": attendee } : {}), ...(admin ? { authorization: `Bearer ${admin}` } : {}) } }, deps);
  return { call, store, setClock: (d) => (clock = new Date(d)) };
}
const A = "attendee-aaaaaaaaaaaaaaaa", B = "attendee-bbbbbbbbbbbbbbbb", C = "attendee-cccccccccccccccc";

test("public reads: index, group, events, next, event, search", async () => {
  const { call } = setup();
  assert.equal((await call("GET", "/v1")).status, 200);
  assert.equal((await call("GET", "/v1/group")).body.stats.members, 582);
  assert.equal((await call("GET", "/v1/events", { query: { when: "past" } })).body.events.length, 2);
  const next = await call("GET", "/v1/events/next");
  assert.equal(next.body.event.id, "900");
  assert.equal(next.body.event.description, undefined, "lists don't carry the long description");
  assert.match((await call("GET", "/v1/events/800")).body.event.description, /AgentCore/);
  assert.equal((await call("GET", "/v1/events/nope")).status, 404);
  const s = await call("GET", "/v1/search", { query: { q: "agentcore seguridad" } });
  assert.equal(s.body.results[0].id, "800");
  assert.equal((await call("GET", "/v1/search", { query: { q: "orquestacion" } })).body.results[0].id, "900", "accent-insensitive");
  assert.equal((await call("GET", "/v1/search", { query: { q: "x" } })).status, 400);
});

test("admin is required for organiser routes", async () => {
  const { call } = setup();
  assert.equal((await call("POST", "/v1/admin/live", { body: { title: "Meetup #6" } })).status, 401);
  assert.equal((await call("POST", "/v1/admin/live", { body: { title: "Meetup #6" }, admin: "wrong" })).status, 401);
  assert.equal((await call("GET", "/v1/admin/proposals", { admin: "secret" })).status, 200);
});

test("live flow: start, check in, ask, vote once, ranking, moderation, raffle, close", async () => {
  const { call } = setup();
  const start = await call("POST", "/v1/admin/live", { body: { title: "AWS Málaga #6", eventId: "900", hours: 3 }, admin: "secret" });
  assert.equal(start.status, 201);
  const code = start.body.code;
  assert.match(code, /^[A-Z2-9]{6}$/);

  assert.equal((await call("POST", `/v1/live/${code}/checkin`, { body: { name: "Ana" } })).status, 400, "needs attendee id");
  assert.equal((await call("POST", `/v1/live/${code}/checkin`, { body: { name: "Ana" }, attendee: A })).body.checkedIn, true);
  await call("POST", `/v1/live/${code}/checkin`, { attendee: A }); // idempotent
  assert.equal((await call("GET", `/v1/live/${code.toLowerCase()}`)).body.counts.checkins, 1, "codes are case-insensitive");

  const q1 = await call("POST", `/v1/live/${code}/questions`, { body: { text: "¿Step Functions Express o Standard?" }, attendee: A });
  const q2 = await call("POST", `/v1/live/${code}/questions`, { body: { text: "¿Cuánto cuesta?", name: "Luis" }, attendee: B });
  assert.equal(q1.status, 201);
  assert.equal((await call("POST", `/v1/live/${code}/questions/${q2.body.id}/vote`, { attendee: A })).body.votes, 1);
  const again = await call("POST", `/v1/live/${code}/questions/${q2.body.id}/vote`, { attendee: A });
  assert.deepEqual([again.body.votes, again.body.alreadyVoted], [1, true]);
  await call("POST", `/v1/live/${code}/questions/${q2.body.id}/vote`, { attendee: C });
  assert.equal((await call("POST", `/v1/live/${code}/questions/nope/vote`, { attendee: C })).status, 404);

  let list = (await call("GET", `/v1/live/${code}/questions`)).body.questions;
  assert.deepEqual(list.map((x) => x.id), [q2.body.id, q1.body.id], "sorted by votes");
  assert.equal(list[0].name, "Luis");

  await call("POST", `/v1/admin/live/${code}/questions/${q1.body.id}/hide`, { admin: "secret" });
  list = (await call("GET", `/v1/live/${code}/questions`)).body.questions;
  assert.equal(list.length, 1, "hidden questions disappear for attendees");
  assert.equal((await call("GET", `/v1/live/${code}/questions`, { admin: "secret" })).body.questions.length, 2, "organisers still see them");

  assert.equal((await call("POST", `/v1/live/${code}/raffle`, { body: {}, attendee: A })).status, 400, "raffle needs a name");
  for (const [who, name] of [[A, "Ana"], [B, "Luis"], [C, "Marta"]]) await call("POST", `/v1/live/${code}/raffle`, { body: { name }, attendee: who });
  assert.equal((await call("POST", `/v1/live/${code}/raffle`, { body: { name: "Ana" }, attendee: A })).body.alreadyJoined, true);
  const d1 = await call("POST", `/v1/admin/live/${code}/raffle/draw`, { body: { count: 2 }, admin: "secret" });
  assert.equal(d1.body.winners.length, 2);
  const d2 = await call("POST", `/v1/admin/live/${code}/raffle/draw`, { body: { count: 2 }, admin: "secret" });
  assert.equal(d2.body.winners.length, 1, "winners are never drawn twice");
  assert.equal(new Set([...d1.body.winners, ...d2.body.winners]).size, 3);
  assert.equal((await call("GET", `/v1/live/${code}`)).body.winners.length, 3);

  await call("POST", `/v1/admin/live/${code}/close`, { admin: "secret" });
  assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: "¿Sigue abierto?" }, attendee: C })).status, 409);
  assert.equal((await call("GET", `/v1/live/${code}/questions`)).status, 200, "reading still works after close");
});

test("limits, validation and expiry", async () => {
  const { call, setClock } = setup();
  const { code } = (await call("POST", "/v1/admin/live", { body: { title: "Meetup", hours: 2 }, admin: "secret" })).body;
  for (let i = 0; i < LIMITS.questionsPerAttendee; i++) assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: `Pregunta ${i}` }, attendee: A })).status, 201);
  assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: "Una más" }, attendee: A })).status, 429);
  assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: "x".repeat(400) }, attendee: B })).body.text.length, LIMITS.questionMax);
  assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: "  " }, attendee: B })).status, 400);
  assert.equal((await call("GET", "/v1/live/BAD")).status, 400);
  assert.equal((await call("GET", "/v1/live/ZZZZZZ")).status, 404);

  setClock("2027-01-21T21:30:00+01:00"); // past openUntil (2h), within retention
  assert.equal((await call("GET", `/v1/live/${code}`)).body.open, false);
  assert.equal((await call("POST", `/v1/live/${code}/questions`, { body: { text: "¿Tarde?" }, attendee: B })).status, 409);
  setClock("2027-01-25T19:00:00+01:00"); // past retention
  assert.equal((await call("GET", `/v1/live/${code}`)).status, 404);
});

test("talk proposals: validate, store, notify, list for admins only", async () => {
  const { call } = setup();
  const sent = [];
  const bad = await call("POST", "/v1/proposals", { body: { title: "Hi" } });
  assert.equal(bad.status, 400);
  const good = { title: "Lo que aprendí migrando a ECS", abstract: "Tres años de contenedores en producción, contados sin filtros.", name: "Ana", contact: "@ana", format: "lightning", lang: "es" };
  const r = await handle({ method: "POST", path: "/v1/proposals", body: good, headers: {} }, { store: new MemoryStore(), feed: async () => FEED, isAdmin: async () => false, now: () => new Date(), randomInt, hash, notify: async (p) => sent.push(p) });
  assert.equal(r.status, 201);
  assert.equal(sent[0].format, "lightning");
  assert.equal(sent[0].source, "api", "unknown sources fall back to api");
  assert.equal((await call("POST", "/v1/proposals", { body: good })).status, 201);
  assert.equal((await call("GET", "/v1/admin/proposals", { admin: "secret" })).body.proposals[0].title, good.title);
});

test("attendee ids are stored hashed", async () => {
  const { call, store } = setup();
  const { code } = (await call("POST", "/v1/admin/live", { body: { title: "Meetup" }, admin: "secret" })).body;
  await call("POST", `/v1/live/${code}/checkin`, { attendee: A });
  const keys = [...store.items.keys()].join(" ");
  assert.ok(!keys.includes(A), "raw attendee id never stored");
  assert.ok(keys.includes(hash(A)));
});
