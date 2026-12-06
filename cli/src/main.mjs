// awsugm: the AWS User Group Málaga CLI.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { ApiError, client } from "./api.mjs";
import * as config from "./config.mjs";
import { formatDate, pickLang, strings } from "./i18n.mjs";
import { boqui, c, clearScreen, fail, gradient, okLine, out, state, visibleLength, wrap } from "./ui.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const BOOL = new Set(["json", "past", "all", "watch", "help", "version", "no-color"]);
const ALIAS = { h: "help", v: "version", n: "name", w: "watch" };

export function parseArgs(argv) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { args.push(...argv.slice(i + 1)); break; }
    const m = a.match(/^--?([a-z-]+)(?:=(.*))?$/i);
    if (!m || /^-\d/.test(a)) { args.push(a); continue; }
    const key = ALIAS[m[1]] ?? m[1];
    if (m[2] !== undefined) flags[key] = m[2];
    else if (BOOL.has(key)) flags[key] = true;
    else if (i + 1 < argv.length) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return { args, flags };
}

const HELP = {
  es: `${"awsugm"} · AWS User Group Málaga

  awsugm                      Boqui y el próximo meetup
  awsugm events [--past|--all] Lista de meetups
  awsugm event <id>           Detalle de un meetup
  awsugm search <tema>        Busca en charlas pasadas y futuras
  awsugm stats                La comunidad en números

  En el meetup (código en pantalla):
  awsugm join <CÓDIGO> [--name "Tu nombre"]   Check-in
  awsugm live                 Estado de la sesión
  awsugm ask "pregunta"       Pregunta al ponente (anónima, o con --name)
  awsugm questions [--watch]  Preguntas por votos
  awsugm vote <id>            Vota una pregunta
  awsugm raffle [--name ...]  Entra en el sorteo

  awsugm propose              Propón una charla
  awsugm config [clave valor] lang es|en · name · api
  awsugm admin ...            Para organizadores (awsugm admin help)

  Opciones: --json (salida para scripts/agentes) · --lang es|en · --no-color`,
  en: `awsugm · AWS User Group Málaga

  awsugm                      Boqui and the next meetup
  awsugm events [--past|--all] Meetup list
  awsugm event <id>           Meetup details
  awsugm search <topic>       Search past and upcoming talks
  awsugm stats                The community in numbers

  At the meetup (code on screen):
  awsugm join <CODE> [--name "Your name"]   Check in
  awsugm live                 Session status
  awsugm ask "question"       Ask the speaker (anonymous, or with --name)
  awsugm questions [--watch]  Questions by votes
  awsugm vote <id>            Upvote a question
  awsugm raffle [--name ...]  Enter the raffle

  awsugm propose              Propose a talk
  awsugm config [key value]   lang es|en · name · api
  awsugm admin ...            For organisers (awsugm admin help)

  Options: --json (output for scripts/agents) · --lang es|en · --no-color`,
};
const ADMIN_HELP = `awsugm admin token [TOKEN]           Save the organiser token (prompted if omitted)
awsugm admin start "<title>" [--hours 4] [--event <meetupId>]
awsugm admin close [CODE]             Close the live session
awsugm admin draw [--count 1]         Draw raffle winners
awsugm admin questions [--watch]      All questions, hidden ones included
awsugm admin hide <id> | unhide <id>  Moderate a question
awsugm admin proposals                Talk proposals
awsugm admin logout                   Forget the token`;

export async function main(argv) {
  const { args, flags } = parseArgs(argv);
  if (flags["no-color"] || flags.json) state.color = false;
  const cfg = config.load();
  const lang = pickLang(flags.lang, cfg.lang);
  const t = strings(lang);
  const base = flags.api ? String(flags.api).replace(/\/+$/, "") : config.apiUrl(cfg);
  const api = client({ base, attendee: config.attendeeId(cfg), token: cfg.adminToken, version: VERSION });
  const json = (data) => out(JSON.stringify(data, null, 2));
  const [cmd = "home", ...rest] = args;

  if (flags.version || cmd === "version") return out(VERSION);
  if (flags.help || cmd === "help") return out(cmd === "admin" || rest[0] === "admin" ? ADMIN_HELP : HELP[lang]);

  const eventLine = (e) => {
    const when = c.dim(formatDate(e.start, lang));
    const where = e.online ? t.online : e.venue?.name ?? "";
    return `${c.orange(e.id.padEnd(10))} ${c.bold(e.title)}\n${" ".repeat(11)}${when}${where ? c.dim(` · ${where}`) : ""}${e.going ? c.dim(` · ${t.going(e.going)}`) : ""}`;
  };
  const eventCard = (label, e) => [
    c.pink(`▍${label}`),
    `  ${c.bold(e.title)}`,
    `  ${c.dim(t.when + ":")} ${formatDate(e.start, lang)}`,
    `  ${c.dim(t.where + ":")} ${e.online ? t.online : [e.venue?.name, e.venue?.city].filter(Boolean).join(", ") || "-"}`,
    ...(e.going ? [`  ${c.green("●")} ${t.going(e.going)}${e.max ? c.dim(` / ${e.max}`) : ""}`] : []),
    `  ${c.blue(e.url)}`,
  ];
  const liveCode = (arg) => {
    const code = (arg ?? cfg.live ?? "").toUpperCase();
    if (!code) throw new UserError(t.noLive);
    return code;
  };
  const shortId = (id) => id.slice(-4);
  const resolveQuestion = async (code, frag) => {
    const { questions } = await api.get(`/live/${code}/questions`);
    const f = String(frag ?? "").toLowerCase();
    const hits = questions.filter((q) => q.id === f || q.id.endsWith(f));
    if (!f || hits.length === 0) throw new UserError(t.noSuchQuestion);
    if (hits.length > 1) throw new UserError(t.ambiguous);
    return hits[0].id;
  };
  const renderQuestions = (code, data, live) => {
    const lines = [c.pink(`▍${live?.title ?? code}`) + c.dim(` · ${code}${live ? ` · ${live.open ? t.open : t.closed}` : ""}`)];
    if (!data.questions.length) lines.push(`  ${c.dim(t.noQuestions)}`);
    for (const q of data.questions) {
      const [first, ...more] = wrap(q.text, Math.min(process.stdout.columns || 80, 88) - 16);
      lines.push(`  ${c.orange(String(q.votes).padStart(3))} ▲  ${c.bold(first)}${q.hidden ? c.red(" [hidden]") : ""}`, ...more.map((l) => `         ${c.bold(l)}`), `         ${c.dim(`#${shortId(q.id)}${q.name ? ` · ${q.name}` : ""}`)}`);
    }
    return lines;
  };
  const watch = async (render) => {
    for (;;) {
      const lines = await render();
      clearScreen();
      out(lines, "", c.dim(t.watching));
      await new Promise((r) => setTimeout(r, 5000));
    }
  };
  const needToken = () => { if (!cfg.adminToken) throw new UserError(t.needToken); };
  const ask = async (rl, label, def) => (await rl.question(`${c.orange("?")} ${label}${def ? c.dim(` (${def})`) : ""}: `)).trim() || def || "";

  switch (cmd) {
    case "home": {
      const [next, group] = await Promise.all([api.get("/events/next"), api.get("/group").catch(() => null)]);
      if (flags.json) return json({ ...next, stats: group?.stats ?? null });
      const art = boqui();
      const title = [c.bold(gradient("AWS User Group Málaga")), c.dim(t.tagline), group?.stats ? c.dim(`${group.stats.members} ${t.members} · ${group.stats.meetups} ${t.meetups}`) : ""];
      if (art.length) {
        const w = Math.max(...art.map(visibleLength));
        out(art.map((l, i) => (i >= 3 && i - 3 < title.length ? `${l}${" ".repeat(w - visibleLength(l))}   ${title[i - 3]}` : l)));
      }
      else out("", ...title.map((l) => `  ${l}`));
      out("");
      if (next.event) out(eventCard(t.next, next.event));
      else if (next.latest) out(`  ${c.dim(t.none)}`, "", eventCard(t.latest, next.latest));
      else out(`  ${c.dim(t.none)}`);
      return out("", c.dim(t.hintHome));
    }
    case "next": {
      const next = await api.get("/events/next");
      if (flags.json) return json(next);
      return out(next.event ? eventCard(t.next, next.event) : [c.dim(t.none), ...(next.latest ? ["", ...eventCard(t.latest, next.latest)] : [])]);
    }
    case "events": {
      const when = flags.all ? "all" : flags.past ? "past" : "upcoming";
      const data = await api.get("/events", { query: { when, limit: flags.limit } });
      if (flags.json) return json(data);
      if (!data.events.length) return out(c.dim(when === "upcoming" ? t.none : t.noEvents));
      return out(c.pink(`▍${when === "past" ? t.past : when === "all" ? `${t.upcoming} + ${t.past}` : t.upcoming}`), ...data.events.map(eventLine));
    }
    case "event": {
      if (!rest[0]) throw new UserError("awsugm event <id>");
      const { event: e } = await api.get(`/events/${encodeURIComponent(rest[0])}`);
      if (flags.json) return json({ event: e });
      return out(eventCard(e.title.length > 0 ? formatDate(e.start, lang) : "", e).slice(1).map((l, i) => (i === 0 ? c.bold(gradient(e.title)) : l.replace(/^ {2}/, ""))), "", wrap(e.description || e.excerpt || ""));
    }
    case "search": {
      const qtext = rest.join(" ");
      if (qtext.length < 2) throw new UserError("awsugm search <tema/topic>");
      const data = await api.get("/search", { query: { q: qtext } });
      if (flags.json) return json(data);
      if (!data.results.length) return out(c.dim(t.noResults(qtext)));
      out(c.dim(t.results(data.results.length, qtext)));
      for (const r of data.results) out("", `${c.orange(r.id.padEnd(10))} ${c.bold(r.title)}`, `${" ".repeat(11)}${c.dim(formatDate(r.start, lang))}`, ...(r.snippet && r.snippet !== r.title ? wrap(r.snippet).map((l) => `${" ".repeat(11)}${l}`) : []));
      return;
    }
    case "stats": {
      const data = await api.get("/group");
      if (flags.json) return json(data);
      const s = data.stats ?? {};
      return out(c.bold(gradient(data.group?.name ?? "AWS User Group Málaga")), `  ${c.orange(String(s.members ?? "-").padStart(5))} ${t.members}`, `  ${c.pink(String(s.meetups ?? "-").padStart(5))} ${t.meetups}`, `  ${c.purple(String(s.attendees ?? "-").padStart(5))} ${t.attendees}`, c.dim(`${t.updated} ${formatDate(data.updatedAt, lang)}`));
    }
    case "join": {
      const code = liveCode(rest[0]);
      if (flags.name) cfg.name = String(flags.name);
      const r = await api.post(`/live/${code}/checkin`, { name: cfg.name });
      cfg.live = code; config.save(cfg);
      if (flags.json) return json(r);
      return out(`${c.green("✔")} ${t.joined(c.bold(r.title))} ${c.dim(`(${code})`)}`, c.dim(t.liveHint));
    }
    case "live": {
      const code = liveCode(rest[0]);
      const r = await api.get(`/live/${code}`);
      if (flags.json) return json(r);
      return out(c.pink(`▍${r.title}`) + c.dim(` · ${code}`), `  ${r.open ? c.green(`● ${t.open}`) : c.dim(`○ ${t.closed}`)}${r.open && r.openUntil ? c.dim(` ${t.until} ${formatDate(r.openUntil, lang)}`) : ""}`, `  ${r.counts.checkins} ${t.checkins} · ${r.counts.questions} ${t.questions} · ${r.counts.raffle} ${t.raffle}`, ...(r.winners.length ? [`  ${c.yellow("★")} ${t.winners}: ${r.winners.join(", ")}`] : []));
    }
    case "ask": {
      const code = liveCode();
      const text = rest.join(" ").trim();
      if (!text) throw new UserError('awsugm ask "..."');
      const r = await api.post(`/live/${code}/questions`, { text, name: flags.name ? String(flags.name) : undefined });
      if (flags.json) return json(r);
      return okLine(`${t.asked.replace("<id>", shortId(r.id))}`);
    }
    case "questions": {
      const code = liveCode(rest[0]);
      const render = async () => { const [data, live] = await Promise.all([api.get(`/live/${code}/questions`), api.get(`/live/${code}`)]); return renderQuestions(code, data, live); };
      if (flags.json) return json(await api.get(`/live/${code}/questions`));
      return flags.watch ? watch(render) : out(await render());
    }
    case "vote": {
      const code = liveCode();
      const id = await resolveQuestion(code, rest[0]);
      const r = await api.post(`/live/${code}/questions/${id}/vote`);
      if (flags.json) return json(r);
      return okLine(r.alreadyVoted ? t.alreadyVoted(r.votes) : t.voted(r.votes));
    }
    case "raffle": {
      const code = liveCode();
      const name = flags.name ? String(flags.name) : cfg.name;
      if (!name) throw new UserError(t.needName);
      const r = await api.post(`/live/${code}/raffle`, { name });
      if (flags.name) { cfg.name = name; config.save(cfg); }
      if (flags.json) return json(r);
      return okLine(r.alreadyJoined ? t.raffleAlready : t.raffleIn);
    }
    case "propose": {
      let p = { title: flags.title, abstract: flags.abstract, name: flags.name ?? cfg.name, contact: flags.contact, format: flags.format, lang: flags["talk-lang"] };
      if (!p.title || !p.abstract || !p.contact) {
        if (!process.stdin.isTTY) throw new UserError("awsugm propose --title ... --abstract ... --name ... --contact ... [--format talk|lightning|workshop] [--talk-lang es|en]");
        out(c.pink(`▍${t.proposeIntro}`));
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          p = { title: p.title || (await ask(rl, t.pTitle)), abstract: p.abstract || (await ask(rl, t.pAbstract)), name: p.name || (await ask(rl, t.pName)), contact: p.contact || (await ask(rl, t.pContact)), format: p.format || (await ask(rl, t.pFormat, "talk")), lang: p.lang || (await ask(rl, t.pLang, lang)) };
        } finally { rl.close(); }
      }
      const r = await api.post("/proposals", { ...p, source: "cli" });
      if (flags.json) return json(r);
      return okLine(t.proposed);
    }
    case "config":
    case "whoami": {
      const key = rest[0];
      if (cmd === "config" && key) {
        if (!["lang", "name", "api"].includes(key)) throw new UserError("awsugm config lang|name|api <value>  (use '-' to reset)");
        const v = rest.slice(1).join(" ");
        if (v === "-" || v === "") delete cfg[key];
        else cfg[key] = key === "lang" ? (v === "en" ? "en" : "es") : v;
        config.save(cfg);
        return okLine(t.configSet(key, cfg[key] ?? "(default)"));
      }
      const view = { api: base, lang, name: cfg.name ?? null, live: cfg.live ?? null, organiser: Boolean(cfg.adminToken), attendeeId: `${cfg.attendeeId.slice(0, 4)}…`, file: config.configPath(), version: VERSION };
      if (flags.json) return json(view);
      return out(Object.entries(view).map(([k, v]) => `${c.dim(k.padEnd(11))} ${v ?? "-"}`));
    }
    case "admin": return admin(rest);
    default:
      throw new UserError(`${lang === "en" ? "Unknown command" : "Comando desconocido"}: ${cmd}. awsugm help`);
  }

  async function admin([sub, ...more]) {
    switch (sub) {
      case "token": {
        let tok = more[0];
        if (!tok || tok === "-") {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try { tok = (await rl.question("Token: ")).trim(); } finally { rl.close(); }
        }
        if (!tok) throw new UserError(t.needToken);
        const check = client({ base, token: tok, version: VERSION });
        await check.get("/admin/proposals"); // throws 401 if wrong
        cfg.adminToken = tok; config.save(cfg);
        return okLine(t.tokenSaved);
      }
      case "logout": delete cfg.adminToken; config.save(cfg); return okLine("ok");
      case "start": {
        needToken();
        const title = more.join(" ") || flags.title;
        if (!title) throw new UserError('awsugm admin start "<title>" [--hours 4] [--event <id>]');
        const r = await api.post("/admin/live", { title, hours: flags.hours ? Number(flags.hours) : undefined, eventId: flags.event ? String(flags.event) : undefined });
        cfg.live = r.code; config.save(cfg);
        if (flags.json) return json(r);
        return out(`${c.green("✔")} ${t.started(c.bold(gradient(r.code)))}`, c.dim(`awsugm join ${r.code} · ${t.until} ${formatDate(r.openUntil, lang)}`));
      }
      case "close": {
        needToken();
        const code = liveCode(more[0]);
        const r = await api.post(`/admin/live/${code}/close`);
        if (flags.json) return json(r);
        return okLine(t.closedOk);
      }
      case "draw": {
        needToken();
        const code = liveCode(more[0]);
        const r = await api.post(`/admin/live/${code}/raffle/draw`, { count: flags.count ? Number(flags.count) : 1 });
        if (flags.json) return json(r);
        if (!r.winners.length) return out(c.dim(t.nobodyLeft));
        return out(c.yellow(`★ ${t.drawn}`), ...r.winners.map((w) => `  ${c.bold(gradient(w))}`), c.dim(`(${r.remaining} left)`));
      }
      case "questions": {
        needToken();
        const code = liveCode(more[0]);
        const render = async () => renderQuestions(code, await api.get(`/live/${code}/questions`), await api.get(`/live/${code}`));
        if (flags.json) return json(await api.get(`/live/${code}/questions`));
        return flags.watch ? watch(render) : out(await render());
      }
      case "hide":
      case "unhide": {
        needToken();
        const code = liveCode();
        const id = await resolveQuestion(code, more[0]);
        const r = await api.post(`/admin/live/${code}/questions/${id}/${sub === "hide" ? "hide" : "show"}`);
        if (flags.json) return json(r);
        return okLine(sub === "hide" ? t.hidden : t.shown);
      }
      case "proposals": {
        needToken();
        const r = await api.get("/admin/proposals");
        if (flags.json) return json(r);
        if (!r.proposals.length) return out(c.dim(t.noProposals));
        for (const p of r.proposals) out("", `${c.orange(p.format.padEnd(10))} ${c.bold(p.title)} ${c.dim(`[${p.lang}${p.source ? ` · ${p.source}` : ""}]`)}`, `${" ".repeat(11)}${p.name} · ${c.blue(p.contact)} · ${c.dim(formatDate(p.createdAt, lang))}`, ...wrap(p.abstract).map((l) => `${" ".repeat(11)}${c.dim(l)}`));
        return;
      }
      default: return out(ADMIN_HELP);
    }
  }
}

export class UserError extends Error {}

export async function run(argv) {
  try {
    await main(argv);
  } catch (e) {
    const lang = pickLang(parseArgs(argv).flags.lang, config.load().lang);
    if (e instanceof UserError) fail(e.message);
    else if (e instanceof ApiError && e.code === "network") fail(strings(lang).network(e.message));
    else if (e instanceof ApiError) fail(`${e.message}${e.status === 401 ? ` · ${strings(lang).needToken}` : ""}`);
    else { fail(String(e?.stack ?? e)); }
    process.exitCode = 1;
  }
}
