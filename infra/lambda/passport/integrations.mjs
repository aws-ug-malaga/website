// Outside services the passport talks to: GitHub OAuth, Builder Center public profiles, SES email.
// Each takes its secrets/clients as arguments so app.mjs stays testable.

const UA = "awsugmalaga-passport/1.0 (+https://github.com/aws-ug-malaga/website)";
const timeout = (ms) => AbortSignal.timeout(ms);

// ---------- GitHub OAuth app ----------
export function githubClient({ clientId, clientSecret }) {
  return {
    async exchange(code, redirectUri) {
      const res = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
        body: JSON.stringify({ client_id: clientId(), client_secret: await clientSecret(), code, redirect_uri: redirectUri }),
        signal: timeout(8000),
      });
      const out = await res.json().catch(() => ({}));
      return out.access_token ?? null;
    },
    async user(token) {
      const h = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": UA };
      const [u, emails] = await Promise.all([
        fetch("https://api.github.com/user", { headers: h, signal: timeout(8000) }).then((r) => (r.ok ? r.json() : null)),
        fetch("https://api.github.com/user/emails", { headers: h, signal: timeout(8000) }).then((r) => (r.ok ? r.json() : [])),
      ]);
      if (!u) return null;
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) : null;
      return { id: String(u.id), login: u.login, name: u.name, avatar: u.avatar_url, email: primary?.email ?? null };
    },
  };
}

// ---------- Builder Center ----------
// Profile pages are server-rendered and embed the public profile as JSON (basicInfo, location, awsPrograms).
export function parseBuilderProfile(html, alias) {
  const i = html.indexOf('"basicInfo"');
  if (i < 0) return null;
  // Walk back to the "profile":{ that wraps basicInfo, then take the balanced JSON object.
  const start = html.lastIndexOf('{"basicInfo"', i + 1);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let k = start; k < html.length; k++) {
    const ch = html[k];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = k + 1; break; }
  }
  if (end < 0) return null;
  let p;
  try { p = JSON.parse(html.slice(start, end)); } catch { return null; }
  const b = p.basicInfo ?? {};
  if (!b.builderProfileId || (b.alias ?? "").toLowerCase() !== alias.toLowerCase() || (p.profileStatus && p.profileStatus !== "ACTIVE")) return null;
  const avatar = typeof b.avatar === "string" && /^https:\/\/avatars\.builderprofile\.aws\.dev\/[\w./-]+$/.test(b.avatar) ? b.avatar : null;
  const programs = (Array.isArray(p.awsPrograms) ? p.awsPrograms : [])
    .map((x) => (typeof x === "string" ? x : x?.name ?? x?.programName ?? x?.type ?? ""))
    .filter((x) => typeof x === "string" && x).map((x) => x.slice(0, 60)).slice(0, 10);
  return {
    id: b.builderProfileId,
    alias: b.alias,
    name: String(b.name ?? "").slice(0, 80),
    headline: String(b.headline || b.bio || "").slice(0, 160),
    avatar,
    country: p.location?.displayLocation?.countryRegion ?? null,
    programs,
    url: `https://builder.aws.com/community/@${b.alias}`,
  };
}

export const builderClient = () => ({
  async profile(alias) {
    const res = await fetch(`https://builder.aws.com/community/@${encodeURIComponent(alias)}`, {
      headers: { "user-agent": `Mozilla/5.0 (compatible; ${UA})`, accept: "text/html" },
      redirect: "follow",
      signal: timeout(8000),
    });
    if (!res.ok) return null;
    return parseBuilderProfile(await res.text(), alias);
  },
});

// ---------- email ----------
const TEXT = {
  es: (code) => ({
    subject: `${code} es tu código para el Pasaporte · AWS UG Málaga`,
    body: `Hola,\n\nTu código para entrar en el Pasaporte de AWS User Group Málaga es:\n\n    ${code}\n\nCaduca en 10 minutos. Si no lo has pedido tú, ignora este email.\n\n— AWS User Group Málaga`,
  }),
  en: (code) => ({
    subject: `${code} is your Passport code · AWS UG Málaga`,
    body: `Hi,\n\nYour code to sign in to the AWS User Group Málaga Passport is:\n\n    ${code}\n\nIt expires in 10 minutes. If you didn't ask for it, ignore this email.\n\n— AWS User Group Málaga`,
  }),
};

export function mailer({ ses, SendEmailCommand, sender }) {
  return {
    async sendCode(to, code, lang) {
      const t = (TEXT[lang] ?? TEXT.es)(code);
      await ses.send(new SendEmailCommand({
        FromEmailAddress: await sender(),
        Destination: { ToAddresses: [to] },
        Content: { Simple: { Subject: { Data: t.subject, Charset: "UTF-8" }, Body: { Text: { Data: t.body, Charset: "UTF-8" } } } },
      }));
    },
  };
}
