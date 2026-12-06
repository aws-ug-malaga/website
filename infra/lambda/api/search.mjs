// Accent-insensitive keyword search over events (title, description, venue).
export const norm = (s = "") => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const STOP = new Set("de la el en y a los las un una con para por del al que se lo como sobre the and of to in on for with".split(" "));

export function search(events, query, max = 10) {
  const terms = norm(query).split(/[^a-z0-9:]+/).filter((t) => t.length > 1 && !STOP.has(t));
  if (!terms.length) return [];
  const scored = [];
  for (const e of events) {
    const title = norm(e.title), body = norm(e.description ?? e.excerpt ?? ""), venue = norm(e.venue?.name ?? "");
    let score = 0, hits = 0;
    for (const t of terms) {
      const inTitle = title.includes(t), inBody = body.includes(t), inVenue = venue.includes(t);
      if (inTitle || inBody || inVenue) hits++;
      score += (inTitle ? 5 : 0) + (inBody ? Math.min(3, body.split(t).length - 1) : 0) + (inVenue ? 2 : 0);
    }
    if (!hits) continue;
    score *= hits / terms.length; // reward matching every term
    scored.push({ e, score, snippet: snippet(e.description ?? e.excerpt ?? "", terms) });
  }
  return scored
    .sort((a, b) => b.score - a.score || Date.parse(b.e.start) - Date.parse(a.e.start))
    .slice(0, max)
    .map(({ e, score, snippet }) => ({ id: e.id, title: e.title, start: e.start, url: e.url, venue: e.venue?.name ?? null, snippet, score: Math.round(score * 10) / 10 }));
}

function snippet(text, terms, width = 180) {
  const n = norm(text);
  let at = -1;
  for (const t of terms) { const i = n.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return text.slice(0, width).trim() + (text.length > width ? "…" : "");
  const start = Math.max(0, at - 60);
  const s = text.slice(start, start + width).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s + (start + width < text.length ? "…" : "");
}
