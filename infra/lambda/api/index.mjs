// Lambda entry point (API Gateway HTTP API, payload v2).
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { handle } from "./app.mjs";
import { DynamoStore } from "./store.mjs";
import { feedLoader, hash, randomInt, tokenMatches } from "./deps.mjs";

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const store = new DynamoStore({ doc, table: process.env.TABLE, lib: { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } });
const feed = feedLoader({ siteUrl: process.env.SITE_URL });
const secrets = new SecretsManagerClient({});
const sns = new SNSClient({});

let adminToken = null, tokenAt = 0;
const isAdmin = async (given) => {
  if (!given) return false;
  if (!adminToken || Date.now() - tokenAt > 300_000) {
    const r = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.ADMIN_SECRET_ARN }));
    adminToken = r.SecretString; tokenAt = Date.now();
  }
  return tokenMatches(given, adminToken);
};

const notify = async (p) => {
  if (!process.env.PROPOSALS_TOPIC_ARN) return;
  try {
    await sns.send(new PublishCommand({
      TopicArn: process.env.PROPOSALS_TOPIC_ARN,
      Subject: `Nueva propuesta de charla: ${p.title}`.slice(0, 99),
      Message: `${p.title}\n\n${p.abstract}\n\nFormato: ${p.format} · Idioma: ${p.lang} · Vía: ${p.source}\nPonente: ${p.name} (${p.contact})\n\nVer todas: awsugm admin proposals`,
    }));
  } catch (e) { console.warn(JSON.stringify({ msg: "proposal notify failed", error: String(e) })); }
};

export const handler = async (event) => {
  // CORS preflight: API Gateway adds the CORS headers, but the status must be 2xx.
  if (event.requestContext?.http?.method === "OPTIONS") return { statusCode: 204, headers: { "cache-control": "max-age=3600" }, body: "" };
  let body = {};
  if (event.body) {
    try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body); }
    catch { return json(400, { error: "bad_json", message: "Body must be JSON" }); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) body = {};
  }
  const req = {
    method: event.requestContext?.http?.method ?? "GET",
    path: event.rawPath ?? "/",
    headers: Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    query: event.queryStringParameters ?? {},
    body,
  };
  try {
    const res = await handle(req, { store, feed, isAdmin, now: () => new Date(), randomInt, hash, notify });
    return json(res.status, res.body);
  } catch (e) {
    console.error(JSON.stringify({ msg: "unhandled", path: req.path, error: String(e), stack: e?.stack }));
    return json(500, { error: "internal", message: "Something went wrong" });
  }
};

const json = (statusCode, body) => ({ statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: JSON.stringify(body) });
