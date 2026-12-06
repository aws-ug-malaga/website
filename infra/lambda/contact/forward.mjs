// Talk proposals from the website go to the attendee API, the single proposals inbox
// (listed by `awsugm admin proposals`, emailed to the organisers by its SNS topic).

/** Map the website's talk form fields onto the attendee API's proposal shape. */
export function toProposal(data, lang) {
  const len = (data.length ?? "").toLowerCase();
  const format = /workshop|taller/.test(len) ? "workshop" : /lightning|relámpago|relampago|\b(5|10)\s*min/.test(len) ? "lightning" : "talk";
  const language = (data.language ?? "").toLowerCase();
  const extra = [data.length && `Duración: ${data.length}`, data.language && `Idioma: ${data.language}`, data.links && `Enlaces: ${data.links}`].filter(Boolean);
  return {
    title: data.title,
    abstract: [data.summary, extra.length ? `\n${extra.join("\n")}` : ""].join(""),
    name: data.name,
    contact: data.email,
    format,
    lang: /^en|ingl|english/.test(language) ? "en" : /^es|espa|spanish|castellano/.test(language) ? "es" : lang === "en" ? "en" : "es",
    source: "web",
  };
}

/** POST the proposal; resolves true on 201, false on any failure (the caller falls back to its own store + email). */
export async function forwardProposal(apiUrl, proposal, fetchImpl = fetch) {
  if (!apiUrl) return false;
  try {
    const res = await fetchImpl(`${apiUrl.replace(/\/+$/, "")}/proposals`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "awsugm-website-contact" },
      body: JSON.stringify(proposal),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 201) return true;
    console.warn(JSON.stringify({ msg: "proposal forward rejected", status: res.status, body: (await res.text()).slice(0, 300) }));
  } catch (e) {
    console.warn(JSON.stringify({ msg: "proposal forward failed", error: String(e) }));
  }
  return false;
}
