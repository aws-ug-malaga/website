// Thin fetch client for the attendee API.
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function client({ base, attendee, token, version }) {
  async function call(method, path, { body, query } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers = { accept: "application/json", "user-agent": `awsugm/${version}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (attendee) headers["x-attendee-id"] = attendee;
    // The organiser token only travels where it matters: admin routes and question lists (to see hidden ones).
    if (token && (path.startsWith("/admin") || /^\/live\/[^/]+\/questions$/.test(path))) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new ApiError(0, "network", String(e?.cause?.code ?? e?.message ?? e));
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? "http", data.message ?? `HTTP ${res.status}`);
    return data;
  }
  return { get: (p, o) => call("GET", p, o), post: (p, body = {}) => call("POST", p, { body }) };
}
