// Builds the site's events feed from the group's public Meetup pages.
// Meetup's pages embed their Apollo cache in __NEXT_DATA__; we read events, venues, photos and the group from it.
// Pure: all network access goes through the fetchText function passed in, so it runs the same in Lambda and locally.

const UA = "Mozilla/5.0 (compatible; awsugmalaga-site-sync/1.0; +https://github.com/hugojm/aws-ug-malaga-website)";
export const PAGES = (group) => [
  `https://www.meetup.com/${group}/`,
  `https://www.meetup.com/${group}/events/`,
  `https://www.meetup.com/${group}/events/?type=past`,
];

export const defaultFetchText = async (url) => {
  const res = await fetch(url, { headers: { "user-agent": UA, "accept-language": "es-ES,es;q=0.9" } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
};

export function apolloState(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return {};
  const data = JSON.parse(m[1]);
  return data?.props?.pageProps?.__APOLLO_STATE__ ?? {};
}

const ref = (state, r) => (r && r.__ref ? state[r.__ref] : null);

/** First paragraph of a Meetup markdown description, as plain text. */
export function excerpt(md = "", max = 280) {
  const para = md
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[*_`#>]+/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim())
    .find((p) => p.length > 30) ?? "";
  return para.length > max ? para.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : para;
}

/** Whole Meetup markdown description as plain text (kept for the attendee API's event detail and search). */
export function plainText(md = "", max = 4000) {
  const t = md
    .replace(/\r\n?/g, "\n")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]+/g, "")
    .split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? t.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : t;
}

/** Meetup photo URLs come as highres_<id>.jpeg; the 600_ variant is a ~600px JPEG. */
const photoUrl = (p) => (p?.highResUrl ? p.highResUrl.replace(/\/highres_(\d+)\.(jpe?g|png|webp)$/i, "/600_$1.jpeg") : null);

export function parse(pagesHtml, group, now = new Date()) {
  const events = new Map();
  let info = null;
  for (const html of pagesHtml) {
    const st = apolloState(html);
    for (const [key, v] of Object.entries(st)) {
      if (key.startsWith("Group:") && v.urlname?.toLowerCase?.() === group.toLowerCase()) {
        info = { name: v.name, url: `https://www.meetup.com/${group}/`, members: v.stats?.memberCounts?.all ?? info?.members ?? null, founded: v.foundedDate ?? info?.founded ?? null };
      }
      if (!key.startsWith("Event:") || !v.id || !v.dateTime) continue;
      if (String(v.status).toUpperCase() === "CANCELLED") continue;
      const g = ref(st, v.group);
      if (g?.urlname && g.urlname.toLowerCase() !== group.toLowerCase()) continue;
      const venue = ref(st, v.venue);
      const photo = ref(st, v.featuredEventPhoto) ?? ref(st, v.displayPhoto);
      const prev = events.get(v.id);
      events.set(v.id, {
        id: String(v.id),
        title: v.title,
        url: v.eventUrl,
        start: v.dateTime,
        end: v.endTime ?? null,
        online: Boolean(v.isOnline) || v.eventType === "ONLINE",
        venue: venue && venue.name && !/online/i.test(venue.name) ? { name: venue.name, address: venue.address ?? "", city: venue.city ?? "" } : null,
        going: v.going?.totalCount ?? prev?.going ?? null,
        max: v.maxTickets || null,
        excerpt: excerpt(v.description) || prev?.excerpt || "",
        description: plainText(v.description) || prev?.description || "",
        photo: photoUrl(photo) ?? prev?.photo ?? null,
      });
    }
  }
  if (!info) {
    // Fall back on any group in the cache (the group page always has exactly one).
    for (const html of pagesHtml) for (const [k, v] of Object.entries(apolloState(html))) if (k.startsWith("Group:") && v.stats) info ??= { name: v.name, url: `https://www.meetup.com/${group}/`, members: v.stats?.memberCounts?.all ?? null, founded: v.foundedDate ?? null };
  }
  const all = [...events.values()].filter((e) => e.title && /^https:\/\/www\.meetup\.com\//.test(e.url ?? ""));
  const t = now.getTime();
  const upcoming = all.filter((e) => Date.parse(e.end ?? e.start) >= t).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const past = all.filter((e) => Date.parse(e.end ?? e.start) < t).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  return { group: info, upcoming, past };
}

/**
 * Fetches the pages and returns { feed, images }: the JSON the site reads, and the photos to copy
 * (key in the bucket + source URL). Photos are served from the site's own origin, as events/img/<id>.jpeg.
 */
export async function buildFeed({ group, fetchText = defaultFetchText, now = new Date() }) {
  const pages = await Promise.all(PAGES(group).map((u) => fetchText(u)));
  const { group: info, upcoming, past } = parse(pages, group, now);
  if (!info || upcoming.length + past.length === 0) throw new Error("Meetup pages parsed to nothing; keeping the previous feed");
  const images = [];
  const withImage = (e) => {
    if (!e.photo) return { ...e, image: null, photo: undefined };
    const key = `events/img/${e.id}.jpeg`;
    images.push({ key, url: e.photo });
    return { ...e, image: key, photo: undefined };
  };
  const feed = {
    updatedAt: now.toISOString(),
    source: info.url,
    group: info,
    stats: { members: info.members, meetups: past.length, attendees: past.reduce((n, e) => n + (e.going ?? 0), 0) },
    upcoming: upcoming.map(withImage),
    past: past.map(withImage),
  };
  return { feed: JSON.parse(JSON.stringify(feed)), images };
}
