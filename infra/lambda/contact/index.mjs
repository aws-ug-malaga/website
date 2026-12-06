// POST /api/contact: a talk proposal, a sponsor/venue offer or an offer to help organise.
// Validates, stores the submission in DynamoDB and emails the co-organizers (Reply-To: the sender).
// Recipients and sender live in SSM (CONFIG_PARAM), never in this public repo.
import { randomUUID } from "node:crypto";
import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { forwardProposal, toProposal } from "./forward.mjs";

const ddb = new DynamoDBClient({});
const ses = new SESv2Client({});
const ssm = new SSMClient({});
const TABLE = process.env.TABLE;
const CONFIG_PARAM = process.env.CONFIG_PARAM;
const RETENTION_DAYS = 548; // ~18 months

let config;
const getConfig = async () => {
  if (!config) {
    const out = await ssm.send(new GetParameterCommand({ Name: CONFIG_PARAM }));
    config = JSON.parse(out.Parameter.Value);
  }
  return config;
};

// What each form type accepts: field -> [required, max length]
const TYPES = {
  talk: { label: "Propuesta de charla", fields: { name: [1, 100], email: [1, 200], title: [1, 160], summary: [1, 2000], length: [1, 20], language: [0, 20], links: [0, 500] } },
  sponsor: { label: "Patrocinio / sede", fields: { name: [1, 100], email: [1, 200], company: [1, 120], offer: [1, 200], message: [0, 2000] } },
  organise: { label: "Ayudar a organizar", fields: { name: [1, 100], email: [1, 200], message: [1, 2000] } },
};
const LABELS = { name: "Nombre", email: "Email", title: "Título", summary: "Resumen", length: "Duración", language: "Idioma", links: "Enlaces", company: "Empresa", offer: "Ofrece", message: "Mensaje" };
const EMAIL = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,190}\.[a-z]{2,24}$/i;

const reply = (statusCode, body) => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) });
const clean = (v) => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();

export const handler = async (event) => {
  if ((event.requestContext?.http?.method ?? "POST") !== "POST") return reply(405, { error: "method" });
  let input;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
    if (raw.length > 12000) return reply(413, { error: "too_large" });
    input = JSON.parse(raw);
  } catch {
    return reply(400, { error: "json" });
  }

  // Bots: the hidden "website" field must stay empty and a human takes a few seconds to fill the form.
  // Answer 200 so a bot learns nothing, but store and send nothing.
  if (clean(input.website) || !(Number(input.elapsedMs) >= 3000)) return reply(200, { ok: true });

  const type = TYPES[input.type];
  if (!type) return reply(400, { error: "type" });
  const data = {};
  for (const [field, [required, max]] of Object.entries(type.fields)) {
    const v = clean(input[field]);
    if (required && !v) return reply(400, { error: "missing", field });
    if (v.length > max) return reply(400, { error: "too_long", field });
    if (v) data[field] = v;
  }
  if (!EMAIL.test(data.email)) return reply(400, { error: "email", field: "email" });
  if (input.consent !== true) return reply(400, { error: "consent", field: "consent" });

  // Talk proposals: the attendee API is the single inbox (it stores and emails them). Fall back to
  // storing + emailing here only if it can't take the proposal, so nothing is ever lost.
  const lang = input.lang === "en" ? "en" : "es";
  if (input.type === "talk" && (await forwardProposal(process.env.ATTENDEE_API_URL, toProposal(data, lang)))) {
    console.log(JSON.stringify({ msg: "submission forwarded", type: "talk" }));
    return reply(200, { ok: true });
  }

  const id = randomUUID();
  const now = new Date();
  const item = {
    pk: { S: `${input.type}#${id}` },
    type: { S: input.type },
    createdAt: { S: now.toISOString() },
    expiresAt: { N: String(Math.floor(now.getTime() / 1000) + RETENTION_DAYS * 86400) },
    lang: { S: input.lang === "en" ? "en" : "es" },
    status: { S: "new" },
  };
  for (const [k, v] of Object.entries(data)) item[k] = { S: v };
  await ddb.send(new PutItemCommand({ TableName: TABLE, Item: item }));

  const { recipients, sender } = await getConfig();
  const subjectBits = { talk: data.title, sponsor: data.company, organise: data.name };
  const lines = Object.entries(data).map(([k, v]) => `${LABELS[k] ?? k}: ${v}`);
  try {
    await ses.send(new SendEmailCommand({
      FromEmailAddress: sender,
      Destination: { ToAddresses: recipients },
      ReplyToAddresses: [data.email],
      Content: {
        Simple: {
          Subject: { Data: `[Web UG Málaga] ${type.label}: ${subjectBits[input.type]}`.slice(0, 200), Charset: "UTF-8" },
          Body: { Text: { Data: `${type.label} recibida desde la web.\n\n${lines.join("\n")}\n\nResponde a este email para contestar directamente a ${data.name}.\nID: ${id}`, Charset: "UTF-8" } },
        },
      },
    }));
  } catch (e) {
    // The submission is safe in DynamoDB; log so the organizers can find it.
    console.error(JSON.stringify({ msg: "email failed", id, error: String(e) }));
  }

  console.log(JSON.stringify({ msg: "submission", type: input.type, id }));
  return reply(200, { ok: true });
};
