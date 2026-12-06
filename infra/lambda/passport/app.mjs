// Passport API, independent of Lambda: handle(req, deps) -> { status, body?, headers?, cookies? }.
// req:  { method, path, query, headers (lower-case), cookies: {name: value}, body }
// deps: { store, now: () => Date, random: (n) => Buffer, hash: (s) => hex,
//         config: () => Promise<{ siteUrl, origins[], githubClientId, organisers[], organiserGithub[] }>,
//         github: { exchange(code, redirectUri), user(token) }, builder: { profile(alias) }, mail: { sendCode(to, code, lang) } }
//
// Routes (all under the site's own origin, through CloudFront):
//   GET  /api/auth/github[?next=/path]   -> GitHub sign-in
//   GET  /api/auth/github/callback        -> back from GitHub, sets the session cookie
//   POST /api/auth/email/start  {email}   -> emails a 6-digit code
//   POST /api/auth/email/verify {email, code}
//   POST /api/auth/logout
//   GET  /api/me                          -> profile + stamps
//   POST /api/me {name}                   -> display name
//   POST /api/me/builder {alias} | POST /api/me/builder/unlink
//   GET  /api/claim/<code>                -> what this stamp is (no login needed)
//   POST /api/claim {code}                -> claim it (login needed, once per person)
//   GET  /api/admin/sessions | POST /api/admin/sessions {title, kind, hours} | POST /api/admin/sessions/<code>/close
//   POST /api/admin/builder/unlink {alias}
import { ConflictError } from "./store.mjs";

export const LIMITS = { sessionDays: 30, otpMinutes: 10, otpAttempts: 5, otpPerHour: 5, nameMax: 60, titleMax: 120, claimHoursMax: 72 };
const SESSION_COOKIE = "ugm_s";
const STATE_COOKIE = "ugm_gh";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const EMAIL = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,190}\.[a-z]{2,24}$/i;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const KINDS = new Set(["event", "challenge"]);

const json = (status, body, extra = {}) => ({ status, body, ...extra });
const fail = (status, error) => json(status, { error });
const redirect = (location, cookies = []) => ({ status: 302, headers: { location }, cookies });
const clean = (s, max) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const epoch = (d) => Math.floor(d.getTime() / 1000);
const safeNext = (n) => (typeof n === "string" && /^\/[A-Za-z0-9/_\-.?=&#%]*$/.test(n) && !n.startsWith("//") ? n : "/pasaporte");
const cookie = (name, value, { maxAge, path = "/" }) => `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

export function newClaimCode(random) {
  const bytes = random(8);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export async function handle(req, deps) {
  const method = req.method.toUpperCase();
  const p = req.path.replace(/\/+$/, "").split("/").filter(Boolean); // ["api", ...]
  if (p[0] !== "api") return fail(404, "not_found");
  const r = p.slice(1);
  const cfg = await deps.config();
  const now = deps.now();

  // Cookie-authenticated writes: JSON only and, when the browser says where it comes from, our own origin.
  if (method === "POST") {
    if (!String(req.headers["content-type"] ?? "").includes("application/json")) return fail(415, "json_only");
    const origin = req.headers.origin;
    if (origin && !cfg.origins.includes(origin)) return fail(403, "origin");
  }

  try {
    // ---------- sign-in ----------
    if (r[0] === "auth") {
      if (method === "GET" && r[1] === "github" && r.length === 2) return githubStart(req, deps, cfg);
      if (method === "GET" && r[1] === "github" && r[2] === "callback") return await githubCallback(req, deps, cfg, now);
      if (method === "POST" && r[1] === "email" && r[2] === "start") return await emailStart(req, deps, now);
      if (method === "POST" && r[1] === "email" && r[2] === "verify") return await emailVerify(req, deps, now);
      if (method === "POST" && r[1] === "logout") {
        const tok = req.cookies[SESSION_COOKIE];
        if (tok) await deps.store.deleteItem(`AUTH#${deps.hash(tok)}`, "SESSION");
        return json(200, { ok: true }, { cookies: [cookie(SESSION_COOKIE, "", { maxAge: 0 })] });
      }
      return fail(404, "not_found");
    }

    // ---------- what a stamp is, before signing in ----------
    if (method === "GET" && r[0] === "claim" && r.length === 2) {
      const s = await stampByCode(deps, r[1]);
      if (!s) return fail(404, "unknown_code");
      return json(200, { title: s.title, kind: s.kind, open: isOpen(s, now), closesAt: s.closesAt });
    }

    // ---------- everything else needs a session ----------
    const user = await currentUser(req, deps, now);
    if (!user) return fail(401, "login");
    const organiser = isOrganiser(user, cfg);

    if (r[0] === "me") {
      if (method === "GET" && r.length === 1) return json(200, await passport(deps, user, organiser));
      if (method === "POST" && r.length === 1) {
        const name = clean(req.body?.name, LIMITS.nameMax);
        if (!name) return fail(400, "name");
        await deps.store.updateItem(`USER#${user.uid}`, "PROFILE", { name });
        return json(200, await passport(deps, { ...user, name }, organiser));
      }
      if (method === "POST" && r[1] === "builder" && r.length === 2) return await linkBuilder(req, deps, user, organiser, now);
      if (method === "POST" && r[1] === "builder" && r[2] === "unlink") {
        if (user.builder) await deps.store.deleteItem(`BUILDER#${user.builder.id}`, "LINK");
        await deps.store.updateItem(`USER#${user.uid}`, "PROFILE", { builder: undefined });
        return json(200, await passport(deps, { ...user, builder: undefined }, organiser));
      }
    }

    if (method === "POST" && r[0] === "claim" && r.length === 1) {
      const code = String(req.body?.code ?? "").toUpperCase();
      const s = await stampByCode(deps, code);
      if (!s) return fail(404, "unknown_code");
      if (!isOpen(s, now)) return fail(410, now < new Date(s.opensAt) ? "not_open_yet" : "closed");
      const stamp = { sid: s.sid, title: s.title, kind: s.kind, at: now.toISOString() };
      const fresh = await deps.store.putIfAbsent(`USER#${user.uid}`, `STAMP#${s.sid}`, stamp);
      if (fresh) await deps.store.addTo("STAMPS", s.sk, "claims", 1);
      return json(200, { already: !fresh, stamp: fresh ? stamp : undefined, passport: await passport(deps, user, organiser) });
    }

    // ---------- organisers ----------
    if (r[0] === "admin") {
      if (!organiser) return fail(403, "organisers_only");
      if (method === "GET" && r[1] === "sessions" && r.length === 2) {
        const items = await deps.store.queryItems("STAMPS", "");
        return json(200, { sessions: items.reverse().slice(0, 100).map((s) => publicSession(s, cfg, now)) });
      }
      if (method === "POST" && r[1] === "sessions" && r.length === 2) {
        const title = clean(req.body?.title, LIMITS.titleMax);
        const kind = KINDS.has(req.body?.kind) ? req.body.kind : "event";
        const hours = Math.min(Math.max(Number(req.body?.hours) || 6, 1), LIMITS.claimHoursMax);
        if (!title) return fail(400, "title");
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = newClaimCode(deps.random);
          const sid = deps.random(6).toString("hex");
          const sk = `${now.toISOString()}#${sid}`;
          if (!(await deps.store.putIfAbsent(`CLAIM#${code}`, "LINK", { sid, ref: sk }))) continue;
          const s = { sid, title, kind, code, opensAt: now.toISOString(), closesAt: new Date(now.getTime() + hours * 3600e3).toISOString(), createdBy: user.uid, claims: 0 };
          await deps.store.putItem("STAMPS", sk, s);
          return json(201, { session: publicSession({ ...s, sk }, cfg, now) });
        }
        return fail(500, "code_collision");
      }
      if (method === "POST" && r[1] === "sessions" && r[3] === "close") {
        const link = await deps.store.getItem(`CLAIM#${String(r[2]).toUpperCase()}`, "LINK");
        if (!link) return fail(404, "unknown_code");
        await deps.store.updateItem("STAMPS", link.ref, { closesAt: now.toISOString() });
        return json(200, { ok: true });
      }
      if (method === "POST" && r[1] === "builder" && r[2] === "unlink") {
        const alias = String(req.body?.alias ?? "").replace(/^@/, "");
        if (!ALIAS.test(alias)) return fail(400, "alias");
        const prof = await deps.builder.profile(alias);
        if (!prof) return fail(404, "builder_not_found");
        const link = await deps.store.getItem(`BUILDER#${prof.id}`, "LINK");
        if (link) {
          await deps.store.deleteItem(`BUILDER#${prof.id}`, "LINK");
          await deps.store.updateItem(`USER#${link.uid}`, "PROFILE", { builder: undefined }).catch(() => {});
        }
        return json(200, { ok: true, unlinked: Boolean(link) });
      }
    }
    return fail(404, "not_found");
  } catch (e) {
    if (e instanceof ConflictError) return fail(409, "conflict");
    throw e;
  }
}

// ---------- sign-in helpers ----------

function githubStart(req, deps, cfg) {
  if (!cfg.githubClientId) return fail(503, "github_not_configured");
  const state = deps.random(16).toString("hex");
  const next = safeNext(req.query?.next);
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", cfg.githubClientId);
  url.searchParams.set("redirect_uri", `${cfg.siteUrl}/api/auth/github/callback`);
  url.searchParams.set("scope", "read:user user:email");
  url.searchParams.set("state", state);
  url.searchParams.set("allow_signup", "true");
  return redirect(url.toString(), [cookie(STATE_COOKIE, `${state}.${encodeURIComponent(next)}`, { maxAge: 600, path: "/api/auth" })]);
}

async function githubCallback(req, deps, cfg, now) {
  const [state, nextEnc] = String(req.cookies[STATE_COOKIE] ?? "").split(".");
  const clear = cookie(STATE_COOKIE, "", { maxAge: 0, path: "/api/auth" });
  if (!state || state !== req.query?.state || !req.query?.code) return redirect("/pasaporte?error=github", [clear]);
  const token = await deps.github.exchange(req.query.code, `${cfg.siteUrl}/api/auth/github/callback`);
  if (!token) return redirect("/pasaporte?error=github", [clear]);
  const gh = await deps.github.user(token);
  if (!gh?.id) return redirect("/pasaporte?error=github", [clear]);

  let uid = (await deps.store.getItem(`GITHUB#${gh.id}`, "LINK"))?.uid;
  const email = gh.email ? gh.email.toLowerCase() : null; // only GitHub's verified primary address
  if (!uid && email) uid = (await deps.store.getItem(`EMAIL#${email}`, "LINK"))?.uid;
  if (!uid) uid = await createUser(deps, now, { name: clean(gh.name || gh.login, LIMITS.nameMax), email, avatar: gh.avatar, githubLogin: gh.login });
  if (!(await deps.store.putIfAbsent(`GITHUB#${gh.id}`, "LINK", { uid }))) uid = (await deps.store.getItem(`GITHUB#${gh.id}`, "LINK")).uid;
  if (email) await deps.store.putIfAbsent(`EMAIL#${email}`, "LINK", { uid });
  const prof = await deps.store.getItem(`USER#${uid}`, "PROFILE");
  const patch = { githubLogin: gh.login };
  if (!prof.avatar && gh.avatar) patch.avatar = gh.avatar;
  if (!prof.email && email) patch.email = email;
  await deps.store.updateItem(`USER#${uid}`, "PROFILE", patch);

  const session = await newSession(deps, uid, now);
  return redirect(safeNext(nextEnc ? decodeURIComponent(nextEnc) : undefined), [clear, session]);
}

async function emailStart(req, deps, now) {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) return fail(400, "email");
  if (String(req.body?.website ?? "")) return json(200, { ok: true }); // honeypot
  const hour = now.toISOString().slice(0, 13);
  const n = await deps.store.increment(`OTPRATE#${email}`, hour, "n", epoch(now) + 7200);
  if (n > LIMITS.otpPerHour) return fail(429, "too_many_codes");
  const code = String(deps.random(4).readUInt32BE(0) % 1_000_000).padStart(6, "0");
  await deps.store.putItem(`OTP#${email}`, "CODE", { hash: deps.hash(`${email}:${code}`), attempts: 0, expiresAt: epoch(now) + LIMITS.otpMinutes * 60 });
  await deps.mail.sendCode(email, code, req.body?.lang === "en" ? "en" : "es");
  return json(200, { ok: true });
}

async function emailVerify(req, deps, now) {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const code = String(req.body?.code ?? "").replace(/\s/g, "");
  if (!EMAIL.test(email) || !/^\d{6}$/.test(code)) return fail(400, "code");
  const otp = await deps.store.getItem(`OTP#${email}`, "CODE");
  if (!otp || otp.expiresAt < epoch(now)) return fail(400, "code_expired");
  if (otp.attempts >= LIMITS.otpAttempts) { await deps.store.deleteItem(`OTP#${email}`, "CODE"); return fail(429, "too_many_attempts"); }
  if (otp.hash !== deps.hash(`${email}:${code}`)) {
    await deps.store.updateItem(`OTP#${email}`, "CODE", { attempts: otp.attempts + 1 });
    return fail(400, "code_wrong");
  }
  await deps.store.deleteItem(`OTP#${email}`, "CODE");
  let uid = (await deps.store.getItem(`EMAIL#${email}`, "LINK"))?.uid;
  if (!uid) {
    uid = await createUser(deps, now, { name: "", email });
    if (!(await deps.store.putIfAbsent(`EMAIL#${email}`, "LINK", { uid }))) uid = (await deps.store.getItem(`EMAIL#${email}`, "LINK")).uid;
  }
  return json(200, { ok: true }, { cookies: [await newSession(deps, uid, now)] });
}

async function createUser(deps, now, fields) {
  const uid = deps.random(9).toString("base64url");
  await deps.store.putItem(`USER#${uid}`, "PROFILE", { uid, createdAt: now.toISOString(), ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v)) });
  return uid;
}

async function newSession(deps, uid, now) {
  const token = deps.random(32).toString("base64url");
  await deps.store.putItem(`AUTH#${deps.hash(token)}`, "SESSION", { uid, expiresAt: epoch(now) + LIMITS.sessionDays * 86400 });
  return cookie(SESSION_COOKIE, token, { maxAge: LIMITS.sessionDays * 86400 });
}

async function currentUser(req, deps, now) {
  const tok = req.cookies[SESSION_COOKIE];
  if (!tok || !/^[A-Za-z0-9_-]{20,80}$/.test(tok)) return null;
  const s = await deps.store.getItem(`AUTH#${deps.hash(tok)}`, "SESSION");
  if (!s || s.expiresAt < epoch(now)) return null; // TTL deletes lazily, so check the time too
  return deps.store.getItem(`USER#${s.uid}`, "PROFILE");
}

const isOrganiser = (u, cfg) => Boolean((u.email && cfg.organisers?.includes(u.email)) || (u.githubLogin && cfg.organiserGithub?.includes(u.githubLogin.toLowerCase())));

// ---------- passport ----------

async function passport(deps, user, organiser) {
  const stamps = (await deps.store.queryItems(`USER#${user.uid}`, "STAMP#"))
    .map(({ sid, title, kind, at }) => ({ sid, title, kind, at }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return {
    user: { name: user.name ?? "", email: user.email ?? null, avatar: user.avatar ?? null, github: user.githubLogin ?? null, since: user.createdAt, builder: user.builder ?? null },
    stamps,
    organiser,
  };
}

async function linkBuilder(req, deps, user, organiser, now) {
  const alias = String(req.body?.alias ?? "").trim().replace(/^https?:\/\/builder\.aws\.com\/community\//i, "").replace(/^@/, "");
  if (!ALIAS.test(alias)) return fail(400, "alias");
  const prof = await deps.builder.profile(alias);
  if (!prof) return fail(404, "builder_not_found");
  const taken = await deps.store.getItem(`BUILDER#${prof.id}`, "LINK");
  if (taken && taken.uid !== user.uid) return fail(409, "builder_taken");
  if (!taken && !(await deps.store.putIfAbsent(`BUILDER#${prof.id}`, "LINK", { uid: user.uid }))) return fail(409, "builder_taken");
  if (user.builder && user.builder.id !== prof.id) await deps.store.deleteItem(`BUILDER#${user.builder.id}`, "LINK");
  const builder = { ...prof, linkedAt: now.toISOString() };
  const patch = { builder };
  if (!user.name && prof.name) patch.name = clean(prof.name, LIMITS.nameMax);
  await deps.store.updateItem(`USER#${user.uid}`, "PROFILE", patch);
  return json(200, await passport(deps, { ...user, ...patch }, organiser));
}

// ---------- stamp sessions ----------

async function stampByCode(deps, code) {
  if (!/^[A-Z2-9]{8}$/.test(String(code))) return null;
  const link = await deps.store.getItem(`CLAIM#${code}`, "LINK");
  if (!link) return null;
  const s = await deps.store.getItem("STAMPS", link.ref);
  return s ? { ...s, sk: link.ref } : null;
}

const isOpen = (s, now) => now >= new Date(s.opensAt) && now < new Date(s.closesAt);
const publicSession = (s, cfg, now) => ({ code: s.code, title: s.title, kind: s.kind, opensAt: s.opensAt, closesAt: s.closesAt, open: isOpen(s, now), claims: s.claims ?? 0, url: `${cfg.siteUrl}/s/${s.code}` });
