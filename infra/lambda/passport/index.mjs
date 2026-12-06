// Lambda adapter for the passport API (HTTP API payload v2, reached through CloudFront /api/*).
// Settings live in SSM, never in this public repo:
//   CONFIG_PARAM (String)        {"siteUrl","origins":[],"githubClientId","organisers":[emails],"organiserGithub":[logins],"sender"}
//   GITHUB_SECRET_PARAM (Secure) the GitHub OAuth app client secret
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { handle } from "./app.mjs";
import { DynamoStore } from "./store.mjs";
import { builderClient, githubClient, mailer } from "./integrations.mjs";

const ssm = new SSMClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const store = new DynamoStore(ddb, process.env.TABLE, { GetCommand, PutCommand, DeleteCommand, QueryCommand, UpdateCommand });

const cache = new Map();
const param = async (name, decrypt = false) => {
  const hit = cache.get(name);
  if (hit && hit.at > Date.now() - 300_000) return hit.value;
  const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }));
  cache.set(name, { value: out.Parameter.Value, at: Date.now() });
  return out.Parameter.Value;
};
const config = async () => {
  const c = JSON.parse(await param(process.env.CONFIG_PARAM));
  const siteUrl = String(c.siteUrl ?? "").replace(/\/$/, "");
  return {
    siteUrl,
    origins: [...new Set([siteUrl, ...(c.origins ?? [])])],
    githubClientId: c.githubClientId ?? "",
    organisers: (c.organisers ?? []).map((e) => e.toLowerCase()),
    organiserGithub: (c.organiserGithub ?? []).map((l) => l.toLowerCase()),
    sender: c.sender,
  };
};

let lastConfig = null;
const deps = {
  store,
  now: () => new Date(),
  random: (n) => randomBytes(n),
  hash: (s) => createHash("sha256").update(s).digest("hex"),
  config: async () => (lastConfig = await config()),
  github: githubClient({ clientId: () => lastConfig?.githubClientId, clientSecret: () => param(process.env.GITHUB_SECRET_PARAM, true) }),
  builder: builderClient(),
  mail: mailer({ ses: new SESv2Client({}), SendEmailCommand, sender: async () => (await config()).sender }),
};

const parseCookies = (list = []) => Object.fromEntries(list.flatMap((c) => c.split(";")).map((c) => c.trim().split("=")).filter(([k]) => k).map(([k, ...v]) => [k, v.join("=")]));

export const handler = async (event) => {
  let body = {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
  if (raw.length > 8000) return { statusCode: 413, headers: { "content-type": "application/json" }, body: '{"error":"too_large"}' };
  if (raw) { try { body = JSON.parse(raw); } catch { return { statusCode: 400, headers: { "content-type": "application/json" }, body: '{"error":"json"}' }; } }
  const req = {
    method: event.requestContext?.http?.method ?? "GET",
    path: event.rawPath ?? "/",
    query: event.queryStringParameters ?? {},
    headers: Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    cookies: parseCookies(event.cookies),
    body,
  };
  try {
    const res = await handle(req, deps);
    if (res.status >= 500) console.error(JSON.stringify({ msg: "error response", path: req.path, res: res.body }));
    // The distribution turns every 403/404 into the site's index.html (custom error pages are distribution-wide),
    // so send those as 400; the reason stays in body.error, which is what the page reads.
    const statusCode = res.status === 403 || res.status === 404 ? 400 : res.status;
    return {
      statusCode,
      headers: { "cache-control": "no-store", ...(res.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}), ...(res.headers ?? {}) },
      cookies: res.cookies ?? [],
      body: res.body !== undefined ? JSON.stringify(res.body) : "",
    };
  } catch (e) {
    console.error(JSON.stringify({ msg: "unhandled", path: req.path, error: String(e?.stack ?? e) }));
    return { statusCode: 500, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: '{"error":"server"}' };
  }
};
