import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { handle } from "../app.mjs";
import { MemoryStore } from "../store.mjs";
import { parseBuilderProfile } from "../integrations.mjs";

const SITE = "https://ug.example";

function setup({ organisers = ["boss@example.com"] } = {}) {
  let clock = new Date("2027-01-15T18:00:00Z");
  const sent = [];
  const profiles = {
    "ana-dev": { id: "b-ana", alias: "ana-dev", name: "Ana Dev", headline: "", avatar: null, country: "ES", programs: ["Community Builder"], url: "https://builder.aws.com/community/@ana-dev" },
  };
  const deps = {
    store: new MemoryStore(),
    now: () => clock,
    random: (n) => randomBytes(n),
    hash: (s) => createHash("sha256").update(s).digest("hex"),
    config: async () => ({ siteUrl: SITE, origins: [SITE], githubClientId: "gh-id", organisers, organiserGithub: ["octoboss"] }),
    github: {
      exchange: async (code) => (code === "good" ? "tok" : null),
      user: async () => ({ id: "42", login: "octo", name: "Octo Cat", avatar: "https://avatars.githubusercontent.com/u/42", email: "ana@example.com" }),
    },
    builder: { profile: async (alias) => profiles[alias.toLowerCase()] ?? null },
    mail: { sendCode: async (to, code) => sent.push({ to, code }) },
  };
  const jar = {};
  const call = async (method, path, body, { headers = {}, query } = {}) => {
    const res = await handle({ method, path, query: query ?? {}, headers: { "content-type": "application/json", origin: SITE, ...headers }, cookies: { ...jar }, body }, deps);
    for (const c of res.cookies ?? []) {
      const [kv, ...attrs] = c.split("; ");
      const [k, v] = kv.split("=");
      if (attrs.includes("Max-Age=0")) delete jar[k]; else jar[k] = v;
    }
    return res;
  };
  const login = async (email) => {
    await call("POST", "/api/auth/email/start", { email });
    const code = sent.filter((s) => s.to === email).at(-1).code;
    const res = await call("POST", "/api/auth/email/verify", { email, code });
    assert.equal(res.status, 200);
  };
  const logout = () => { for (const k of Object.keys(jar)) delete jar[k]; };
  return { deps, call, login, logout, sent, jar, tick: (ms) => (clock = new Date(clock.getTime() + ms)) };
}

test("email code signs in, /api/me shows an empty passport", async () => {
  const t = setup();
  assert.equal((await t.call("GET", "/api/me")).status, 401);
  await t.login("Ana@Example.com".toLowerCase());
  const me = await t.call("GET", "/api/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, "ana@example.com");
  assert.deepEqual(me.body.stamps, []);
  assert.equal(me.body.organiser, false);
});

test("a wrong code counts attempts and the code dies after 5 tries", async () => {
  const t = setup();
  await t.call("POST", "/api/auth/email/start", { email: "a@example.com" });
  const good = t.sent[0].code;
  const bad = good === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await t.call("POST", "/api/auth/email/verify", { email: "a@example.com", code: bad })).body.error, "code_wrong");
  assert.equal((await t.call("POST", "/api/auth/email/verify", { email: "a@example.com", code: good })).status, 429);
  assert.equal((await t.call("POST", "/api/auth/email/verify", { email: "a@example.com", code: good })).body.error, "code_expired");
});

test("codes expire and are rate-limited per address", async () => {
  const t = setup();
  await t.call("POST", "/api/auth/email/start", { email: "a@example.com" });
  t.tick(11 * 60e3);
  assert.equal((await t.call("POST", "/api/auth/email/verify", { email: "a@example.com", code: t.sent[0].code })).body.error, "code_expired");
  for (let i = 0; i < 4; i++) assert.equal((await t.call("POST", "/api/auth/email/start", { email: "a@example.com" })).status, 200);
  assert.equal((await t.call("POST", "/api/auth/email/start", { email: "a@example.com" })).status, 429);
});

test("writes need JSON from our own origin", async () => {
  const t = setup();
  assert.equal((await t.call("POST", "/api/auth/email/start", { email: "a@example.com" }, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await t.call("POST", "/api/auth/email/start", { email: "a@example.com" }, { headers: { "content-type": "text/plain" } })).status, 415);
});

test("organiser creates a stamp; attendee claims it once; closed stamps refuse", async () => {
  const t = setup();
  await t.login("boss@example.com");
  const created = await t.call("POST", "/api/admin/sessions", { title: "Meetup enero: Bedrock", kind: "event", hours: 3 });
  assert.equal(created.status, 201);
  const { code, url } = created.body.session;
  assert.match(code, /^[A-Z2-9]{8}$/);
  assert.equal(url, `${SITE}/s/${code}`);

  t.logout();
  const info = await t.call("GET", `/api/claim/${code}`);
  assert.deepEqual([info.body.title, info.body.open], ["Meetup enero: Bedrock", true]);
  assert.equal((await t.call("POST", "/api/claim", { code })).status, 401);

  await t.login("ana@example.com");
  const first = await t.call("POST", "/api/claim", { code: code.toLowerCase() });
  assert.equal(first.body.already, false);
  assert.equal(first.body.passport.stamps.length, 1);
  const again = await t.call("POST", "/api/claim", { code });
  assert.equal(again.body.already, true);
  assert.equal(again.body.passport.stamps.length, 1);

  t.logout();
  await t.login("boss@example.com");
  const list = await t.call("GET", "/api/admin/sessions");
  assert.equal(list.body.sessions[0].claims, 1);
  t.tick(4 * 3600e3);
  t.logout();
  await t.login("late@example.com");
  assert.equal((await t.call("POST", "/api/claim", { code })).body.error, "closed");
});

test("organiser can close a stamp early; non-organisers can't use admin routes", async () => {
  const t = setup();
  await t.login("ana@example.com");
  assert.equal((await t.call("POST", "/api/admin/sessions", { title: "x" })).status, 403);
  t.logout();
  await t.login("boss@example.com");
  const { code } = (await t.call("POST", "/api/admin/sessions", { title: "Reto S3", kind: "challenge" })).body.session;
  await t.call("POST", `/api/admin/sessions/${code}/close`, {});
  assert.equal((await t.call("GET", `/api/claim/${code}`)).body.open, false);
});

test("GitHub sign-in checks state and joins the account of the same verified email", async () => {
  const t = setup();
  await t.login("ana@example.com");
  const emailUid = [...t.deps.store.items.values()].find((i) => i.pk === "EMAIL#ana@example.com").uid;
  t.logout();

  const start = await t.call("GET", "/api/auth/github", undefined, { query: { next: "/s/ABCDEFGH" } });
  assert.equal(start.status, 302);
  const state = new URL(start.headers.location).searchParams.get("state");
  assert.equal(new URL(start.headers.location).searchParams.get("redirect_uri"), `${SITE}/api/auth/github/callback`);

  const forged = await t.call("GET", "/api/auth/github/callback", undefined, { query: { code: "good", state: "nope" } });
  assert.equal(forged.headers.location, "/pasaporte?error=github");

  const s2 = await t.call("GET", "/api/auth/github");
  const st2 = new URL(s2.headers.location).searchParams.get("state");
  const cb = await t.call("GET", "/api/auth/github/callback", undefined, { query: { code: "good", state: st2 } });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.location, "/pasaporte");
  const me = await t.call("GET", "/api/me");
  assert.equal(me.body.user.github, "octo");
  assert.equal([...t.deps.store.items.values()].find((i) => i.pk === "GITHUB#42").uid, emailUid);
  assert.ok(state);
});

test("GitHub sign-in only redirects to our own paths", async () => {
  const t = setup();
  const start = await t.call("GET", "/api/auth/github", undefined, { query: { next: "//evil.example/x" } });
  const state = new URL(start.headers.location).searchParams.get("state");
  const cb = await t.call("GET", "/api/auth/github/callback", undefined, { query: { code: "good", state } });
  assert.equal(cb.headers.location, "/pasaporte");
});

test("Builder Center alias links once per profile and can be unlinked", async () => {
  const t = setup();
  await t.login("ana@example.com");
  assert.equal((await t.call("POST", "/api/me/builder", { alias: "nobody-here" })).status, 404);
  const linked = await t.call("POST", "/api/me/builder", { alias: "https://builder.aws.com/community/@ana-dev" });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.user.builder.name, "Ana Dev");
  assert.equal(linked.body.user.name, "Ana Dev"); // fills an empty display name

  t.logout();
  await t.login("someone@example.com");
  assert.equal((await t.call("POST", "/api/me/builder", { alias: "@ana-dev" })).body.error, "builder_taken");

  t.logout();
  await t.login("ana@example.com");
  assert.equal((await t.call("POST", "/api/me/builder/unlink", {})).body.user.builder, null);
  t.logout();
  await t.login("someone@example.com");
  assert.equal((await t.call("POST", "/api/me/builder", { alias: "ana-dev" })).status, 200);
});

test("logout ends the session server-side", async () => {
  const t = setup();
  await t.login("ana@example.com");
  const token = t.jar.ugm_s;
  await t.call("POST", "/api/auth/logout", {});
  const res = await handle({ method: "GET", path: "/api/me", headers: {}, cookies: { ugm_s: token } }, t.deps);
  assert.equal(res.status, 401);
});

test("parseBuilderProfile reads the profile JSON embedded in the page", () => {
  const html = `<html><script id="x" type="application/json">{"profile":{"queries":[{"state":{"data":{"profile":{"basicInfo":{"builderProfileId":"8e0f-1","alias":"ana-dev","name":"Ana \\"Dev\\" {López}","avatar":"https://avatars.builderprofile.aws.dev/abc.webp","bio":"Builder","headline":""},"location":{"displayLocation":{"countryRegion":"ES"}},"socials":{},"awsPrograms":[{"name":"Community Builder"}],"profileStatus":"ACTIVE"}}}}]}}</script></html>`;
  const p = parseBuilderProfile(html, "Ana-Dev");
  assert.deepEqual(p, { id: "8e0f-1", alias: "ana-dev", name: 'Ana "Dev" {López}', headline: "Builder", avatar: "https://avatars.builderprofile.aws.dev/abc.webp", country: "ES", programs: ["Community Builder"], url: "https://builder.aws.com/community/@ana-dev" });
  assert.equal(parseBuilderProfile(html, "someone-else"), null);
  assert.equal(parseBuilderProfile("<html>no profile</html>", "ana-dev"), null);
});
