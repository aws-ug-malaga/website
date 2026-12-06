// The attendee API, independent of Lambda: handle(request, deps) -> { status, body }.
// deps: { store, feed: () => Promise<events.json>, isAdmin: (token) => Promise<boolean>, now: () => Date, randomInt, hash, notify? }
import { LimitError, NotFoundError } from "./store.mjs";
import { search } from "./search.mjs";

export const VERSION = "1.0.0";
export const LIMITS = { questionsPerAttendee: 5, questionMax: 280, nameMax: 40, liveHoursMax: 12, retentionHours: 48 };
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const ok = (body, status = 200) => ({ status, body });
const err = (status, code, message) => ({ status, body: { error: code, message } });

const clean = (s, max) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const cleanBlock = (s, max) => (typeof s === "string" ? s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const validAttendee = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(id);
const validCode = (c) => typeof c === "string" && /^[A-Z2-9]{6}$/.test(c);
const publicEvent = (e) => e && ({ id: e.id, title: e.title, url: e.url, start: e.start, end: e.end, online: e.online, venue: e.venue, going: e.going, max: e.max, excerpt: e.excerpt, image: e.image });

export function newCode(randomInt) { let c = ""; for (let i = 0; i < 6; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]; return c; }
export function newId(now, randomInt) { return now.getTime().toString(36) + Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(36)]).join(""); }

export async function handle(req, deps) {
  const method = req.method.toUpperCase();
  const parts = req.path.replace(/\/+$/, "").split("/").filter(Boolean); // ["v1", ...]
  if (parts[0] !== "v1") return err(404, "not_found", "Use /v1");
  const p = parts.slice(1);
  const body = req.body ?? {};
  const q = req.query ?? {};
  const now = deps.now();
  const attendee = req.headers["x-attendee-id"];
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");

  try {
    // ---------- public, read-only ----------
    if (method === "GET" && p.length === 0) {
      return ok({ name: "AWS User Group Málaga API", version: VERSION, docs: "https://github.com/hugojm/aws-ug-malaga-website#attendee-api", limits: LIMITS });
    }
    if (method === "GET" && p[0] === "group" && p.length === 1) {
      const f = await deps.feed();
      return ok({ group: f.group, stats: f.stats, updatedAt: f.updatedAt });
    }
    if (method === "GET" && p[0] === "events") {
      const f = await deps.feed();
      if (p.length === 1) {
        const when = q.when ?? "all";
        const limit = Math.min(Math.max(parseInt(q.limit ?? "50", 10) || 50, 1), 100);
        const upcoming = (f.upcoming ?? []).map(publicEvent), past = (f.past ?? []).map(publicEvent);
        const list = when === "upcoming" ? upcoming : when === "past" ? past : [...upcoming, ...past];
        return ok({ events: list.slice(0, limit), updatedAt: f.updatedAt });
      }
      if (p.length === 2 && p[1] === "next") {
        const e = (f.upcoming ?? [])[0];
        return ok({ event: publicEvent(e) ?? null, latest: e ? null : publicEvent((f.past ?? [])[0]) ?? null });
      }
      if (p.length === 2) {
        const e = [...(f.upcoming ?? []), ...(f.past ?? [])].find((x) => x.id === p[1]);
        if (!e) return err(404, "not_found", "No event with that id");
        return ok({ event: { ...publicEvent(e), description: e.description ?? e.excerpt ?? "" } });
      }
    }
    if (method === "GET" && p[0] === "search" && p.length === 1) {
      const query = clean(q.q, 100);
      if (query.length < 2) return err(400, "bad_query", "q needs at least 2 characters");
      const f = await deps.feed();
      return ok({ query, results: search([...(f.upcoming ?? []), ...(f.past ?? [])], query) });
    }

    // ---------- talk proposals ----------
    if (method === "POST" && p[0] === "proposals" && p.length === 1) {
      const prop = {
        title: clean(body.title, 120), abstract: cleanBlock(body.abstract, 2000), name: clean(body.name, 80), contact: clean(body.contact, 120),
        format: ["talk", "lightning", "workshop"].includes(body.format) ? body.format : "talk",
        lang: ["es", "en"].includes(body.lang) ? body.lang : "es",
        source: ["cli", "web", "mcp"].includes(body.source) ? body.source : "api",
      };
      if (prop.title.length < 5 || prop.abstract.length < 20 || prop.name.length < 2 || prop.contact.length < 3) {
        return err(400, "invalid", "title (5+), abstract (20+), name and contact are required");
      }
      const rec = { id: newId(now, deps.randomInt), createdAt: now.toISOString(), ...prop };
      await deps.store.addProposal(rec);
      await deps.notify?.(rec);
      return ok({ id: rec.id, received: true }, 201);
    }

    // ---------- live session (needs the code on screen) ----------
    if (p[0] === "live" && p.length >= 2) {
      const code = String(p[1]).toUpperCase();
      if (!validCode(code)) return err(400, "bad_code", "Codes are 6 letters/digits, as shown on screen");
      const live = await deps.store.getLive(code);
      const expired = live && live.expiresAt * 1000 < now.getTime();
      if (!live || expired) return err(404, "no_live", "No live session with that code (or it has ended)");
      const sub = p.slice(2);
      const closed = Boolean(live.closed) || (live.openUntil ? Date.parse(live.openUntil) < now.getTime() : false);

      if (method === "GET" && sub.length === 0) {
        return ok({ code, title: live.title, eventId: live.eventId ?? null, open: !closed, openUntil: live.openUntil ?? null, winners: (live.winners ?? []).map((w) => w.name), counts: await deps.store.counts(code) });
      }
      if (method === "GET" && sub[0] === "questions" && sub.length === 1) {
        const admin = await deps.isAdmin(bearer);
        const qs = (await deps.store.listQuestions(code))
          .filter((x) => admin || !x.hidden)
          .sort((a, b) => b.votes - a.votes || a.createdAt.localeCompare(b.createdAt))
          .map(({ qid, text, name, votes, createdAt, hidden }) => ({ id: qid, text, name: name || null, votes, createdAt, ...(admin ? { hidden } : {}) }));
        return ok({ code, questions: qs });
      }

      // Writes below: open session + attendee id
      if (method === "POST") {
        if (closed) return err(409, "closed", "This live session is closed");
        if (!validAttendee(attendee)) return err(400, "no_attendee", "Send an x-attendee-id header (16-64 chars, the CLI makes one)");
        const who = deps.hash(attendee);
        const exp = live.expiresAt;
        if (sub[0] === "checkin" && sub.length === 1) {
          await deps.store.checkin(code, who, { name: clean(body.name, LIMITS.nameMax), at: now.toISOString(), expiresAt: exp });
          return ok({ code, title: live.title, checkedIn: true });
        }
        if (sub[0] === "questions" && sub.length === 1) {
          const text = clean(body.text, LIMITS.questionMax);
          if (text.length < 3) return err(400, "invalid", "Question text is required (3-280 chars)");
          const qid = newId(now, deps.randomInt);
          await deps.store.addQuestion(code, who, { qid, text, name: clean(body.name, LIMITS.nameMax), createdAt: now.toISOString(), expiresAt: exp }, LIMITS.questionsPerAttendee);
          return ok({ id: qid, text }, 201);
        }
        if (sub[0] === "questions" && sub.length === 3 && sub[2] === "vote") {
          const r = await deps.store.vote(code, sub[1], who);
          return ok({ id: sub[1], votes: r.votes, alreadyVoted: r.already });
        }
        if (sub[0] === "raffle" && sub.length === 1) {
          const name = clean(body.name, LIMITS.nameMax);
          if (name.length < 2) return err(400, "invalid", "A name is required so the winner can be called out");
          const r = await deps.store.joinRaffle(code, who, { name, at: now.toISOString(), expiresAt: exp });
          return ok({ joined: true, alreadyJoined: r.already });
        }
      }
    }

    // ---------- organisers ----------
    if (p[0] === "admin") {
      if (!(await deps.isAdmin(bearer))) return err(401, "unauthorized", "Admin token required");
      if (method === "POST" && p[1] === "live" && p.length === 2) {
        const title = clean(body.title, 120);
        if (title.length < 3) return err(400, "invalid", "title is required");
        const hours = Math.min(Math.max(Number(body.hours) || 4, 1), LIMITS.liveHoursMax);
        let code;
        for (let i = 0; i < 5; i++) {
          code = newCode(deps.randomInt);
          try {
            await deps.store.createLive(code, { title, eventId: clean(body.eventId, 20) || null, createdAt: now.toISOString(), expiresAt: Math.floor(now.getTime() / 1000) + (hours + LIMITS.retentionHours) * 3600, openUntil: new Date(now.getTime() + hours * 3600e3).toISOString() });
            return ok({ code, title, openUntil: new Date(now.getTime() + hours * 3600e3).toISOString() }, 201);
          } catch (e) { if (!(e instanceof LimitError)) throw e; }
        }
        return err(500, "code_collision", "Try again");
      }
      if (p[1] === "live" && p.length >= 3) {
        const code = String(p[2]).toUpperCase();
        const live = validCode(code) ? await deps.store.getLive(code) : null;
        if (!live) return err(404, "no_live", "No live session with that code");
        if (method === "POST" && p[3] === "close" && p.length === 4) { await deps.store.closeLive(code); return ok({ code, closed: true }); }
        if (method === "POST" && p[3] === "raffle" && p[4] === "draw" && p.length === 5) {
          const count = Math.min(Math.max(parseInt(body.count ?? 1, 10) || 1, 1), 20);
          const already = new Set((live.winners ?? []).map((w) => w.who));
          const pool = (await deps.store.raffleEntries(code)).filter((e) => !already.has(e.who));
          const winners = [];
          while (winners.length < count && pool.length) winners.push(pool.splice(deps.randomInt(pool.length), 1)[0]);
          if (winners.length) await deps.store.addWinners(code, winners);
          return ok({ code, winners: winners.map((w) => w.name), remaining: pool.length });
        }
        if (method === "POST" && p[3] === "questions" && p.length === 6 && (p[5] === "hide" || p[5] === "show")) {
          await deps.store.setHidden(code, p[4], p[5] === "hide");
          return ok({ id: p[4], hidden: p[5] === "hide" });
        }
      }
      if (method === "GET" && p[1] === "proposals" && p.length === 2) return ok({ proposals: await deps.store.listProposals() });
    }
    return err(404, "not_found", `No route for ${method} ${req.path}`);
  } catch (e) {
    if (e instanceof LimitError) return err(429, "limit", e.message === "question limit" ? `Max ${LIMITS.questionsPerAttendee} questions per person per session` : e.message);
    if (e instanceof NotFoundError) return err(404, "not_found", "Not found");
    throw e;
  }
}
