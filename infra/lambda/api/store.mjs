// Storage for live sessions, questions, votes, raffle and talk proposals.
// Two implementations with the same interface: DynamoStore (Lambda) and MemoryStore (tests, dev server).
//
// DynamoDB single table, pk/sk, TTL attribute `expiresAt` (epoch seconds):
//   LIVE#<code>  META              { title, eventId, createdAt, expiresAt, closed, winners[] }
//   LIVE#<code>  Q#<qid>           { qid, text, name, votes, hidden, createdAt, expiresAt }
//   LIVE#<code>  V#<qid>#<who>     vote marker (one per attendee per question)
//   LIVE#<code>  QC#<who>          { n } questions asked by that attendee
//   LIVE#<code>  C#<who>           { name, at } check-in
//   LIVE#<code>  R#<who>           { name, at } raffle entry
//   PROPOSAL     <iso>#<id>        { id, title, abstract, format, lang, name, contact, createdAt }
// <who> is a hash of the attendee id, never the id itself.

export class LimitError extends Error {}
export class NotFoundError extends Error {}

export class MemoryStore {
  constructor() { this.items = new Map(); }
  #k(pk, sk) { return `${pk}\u0000${sk}`; }
  #get(pk, sk) { return this.items.get(this.#k(pk, sk)); }
  #put(pk, sk, v) { this.items.set(this.#k(pk, sk), { pk, sk, ...v }); }
  #query(pk, prefix) { return [...this.items.values()].filter((i) => i.pk === pk && i.sk.startsWith(prefix)); }

  async getLive(code) { const m = this.#get(`LIVE#${code}`, "META"); return m ? { ...m } : null; }
  async createLive(code, meta) {
    if (this.#get(`LIVE#${code}`, "META")) throw new LimitError("code exists");
    this.#put(`LIVE#${code}`, "META", { ...meta, closed: false, winners: [] });
  }
  async closeLive(code) { const m = this.#get(`LIVE#${code}`, "META"); if (!m) throw new NotFoundError(); m.closed = true; }
  async checkin(code, who, rec) { if (!this.#get(`LIVE#${code}`, `C#${who}`)) this.#put(`LIVE#${code}`, `C#${who}`, rec); }
  async addQuestion(code, who, q, max) {
    const c = this.#get(`LIVE#${code}`, `QC#${who}`) ?? { n: 0 };
    if (c.n >= max) throw new LimitError("question limit");
    this.#put(`LIVE#${code}`, `QC#${who}`, { n: c.n + 1 });
    this.#put(`LIVE#${code}`, `Q#${q.qid}`, { ...q, votes: 0, hidden: false });
  }
  async listQuestions(code) { return this.#query(`LIVE#${code}`, "Q#").map(({ pk, sk, ...q }) => q); }
  async vote(code, qid, who) {
    const q = this.#get(`LIVE#${code}`, `Q#${qid}`);
    if (!q) throw new NotFoundError();
    if (this.#get(`LIVE#${code}`, `V#${qid}#${who}`)) return { already: true, votes: q.votes };
    this.#put(`LIVE#${code}`, `V#${qid}#${who}`, { at: Date.now() });
    q.votes += 1;
    return { already: false, votes: q.votes };
  }
  async setHidden(code, qid, hidden) { const q = this.#get(`LIVE#${code}`, `Q#${qid}`); if (!q) throw new NotFoundError(); q.hidden = hidden; }
  async joinRaffle(code, who, rec) {
    if (this.#get(`LIVE#${code}`, `R#${who}`)) return { already: true };
    this.#put(`LIVE#${code}`, `R#${who}`, { ...rec, who });
    return { already: false };
  }
  async raffleEntries(code) { return this.#query(`LIVE#${code}`, "R#").map(({ who, name }) => ({ who, name })); }
  async addWinners(code, winners) { const m = this.#get(`LIVE#${code}`, "META"); m.winners = [...(m.winners ?? []), ...winners]; }
  async counts(code) { return { checkins: this.#query(`LIVE#${code}`, "C#").length, raffle: this.#query(`LIVE#${code}`, "R#").length, questions: this.#query(`LIVE#${code}`, "Q#").length }; }
  async addProposal(p) { this.#put("PROPOSAL", `${p.createdAt}#${p.id}`, p); }
  async listProposals() { return this.#query("PROPOSAL", "").map(({ pk, sk, ...p }) => p).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
}

// DynamoDB rejects an empty string in a key condition, so an empty prefix means "whole partition".
const keyCond = (pk, prefix) => (prefix
  ? { KeyConditionExpression: "pk = :p AND begins_with(sk, :s)", ExpressionAttributeValues: { ":p": pk, ":s": prefix } }
  : { KeyConditionExpression: "pk = :p", ExpressionAttributeValues: { ":p": pk } });

export class DynamoStore {
  constructor({ doc, table, lib }) { this.doc = doc; this.table = table; this.lib = lib; }
  async #queryAll(pk, prefix, extra = {}) {
    const { QueryCommand } = this.lib;
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await this.doc.send(new QueryCommand({ TableName: this.table, ...keyCond(pk, prefix), ExclusiveStartKey, ...extra }));
      out.push(...(r.Items ?? []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }
  async #count(pk, prefix) {
    const { QueryCommand } = this.lib;
    let n = 0, ExclusiveStartKey;
    do {
      const r = await this.doc.send(new QueryCommand({ TableName: this.table, ...keyCond(pk, prefix), Select: "COUNT", ExclusiveStartKey }));
      n += r.Count ?? 0;
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return n;
  }
  #cond(e) { return e?.name === "ConditionalCheckFailedException"; }

  async getLive(code) {
    const r = await this.doc.send(new this.lib.GetCommand({ TableName: this.table, Key: { pk: `LIVE#${code}`, sk: "META" } }));
    return r.Item ?? null;
  }
  async createLive(code, meta) {
    try {
      await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: { pk: `LIVE#${code}`, sk: "META", ...meta, closed: false, winners: [] }, ConditionExpression: "attribute_not_exists(pk)" }));
    } catch (e) { if (this.#cond(e)) throw new LimitError("code exists"); throw e; }
  }
  async closeLive(code) {
    try {
      await this.doc.send(new this.lib.UpdateCommand({ TableName: this.table, Key: { pk: `LIVE#${code}`, sk: "META" }, UpdateExpression: "SET #c = :t", ExpressionAttributeNames: { "#c": "closed" }, ConditionExpression: "attribute_exists(pk)", ExpressionAttributeValues: { ":t": true } }));
    } catch (e) { if (this.#cond(e)) throw new NotFoundError(); throw e; }
  }
  async checkin(code, who, rec) {
    try {
      await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: { pk: `LIVE#${code}`, sk: `C#${who}`, ...rec }, ConditionExpression: "attribute_not_exists(pk)" }));
    } catch (e) { if (!this.#cond(e)) throw e; }
  }
  async addQuestion(code, who, q, max) {
    try {
      await this.doc.send(new this.lib.UpdateCommand({
        TableName: this.table, Key: { pk: `LIVE#${code}`, sk: `QC#${who}` },
        UpdateExpression: "ADD n :one SET expiresAt = :exp",
        ConditionExpression: "attribute_not_exists(n) OR n < :max",
        ExpressionAttributeValues: { ":one": 1, ":max": max, ":exp": q.expiresAt },
      }));
    } catch (e) { if (this.#cond(e)) throw new LimitError("question limit"); throw e; }
    await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: { pk: `LIVE#${code}`, sk: `Q#${q.qid}`, ...q, votes: 0, hidden: false } }));
  }
  async listQuestions(code) { return (await this.#queryAll(`LIVE#${code}`, "Q#")).map(({ pk, sk, ...q }) => q); }
  async vote(code, qid, who) {
    const { TransactWriteCommand } = this.lib;
    const pk = `LIVE#${code}`;
    try {
      await this.doc.send(new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { pk, sk: `V#${qid}#${who}`, at: Date.now() }, ConditionExpression: "attribute_not_exists(pk)" } },
          { Update: { TableName: this.table, Key: { pk, sk: `Q#${qid}` }, UpdateExpression: "ADD votes :one", ConditionExpression: "attribute_exists(pk)", ExpressionAttributeValues: { ":one": 1 } } },
        ],
      }));
    } catch (e) {
      if (e?.name === "TransactionCanceledException") {
        const [voteR, qR] = e.CancellationReasons ?? [];
        if (qR?.Code === "ConditionalCheckFailed") throw new NotFoundError();
        if (voteR?.Code === "ConditionalCheckFailed") {
          const r = await this.doc.send(new this.lib.GetCommand({ TableName: this.table, Key: { pk, sk: `Q#${qid}` } }));
          return { already: true, votes: r.Item?.votes ?? 0 };
        }
      }
      throw e;
    }
    const r = await this.doc.send(new this.lib.GetCommand({ TableName: this.table, Key: { pk, sk: `Q#${qid}` } }));
    return { already: false, votes: r.Item?.votes ?? 1 };
  }
  async setHidden(code, qid, hidden) {
    try {
      await this.doc.send(new this.lib.UpdateCommand({ TableName: this.table, Key: { pk: `LIVE#${code}`, sk: `Q#${qid}` }, UpdateExpression: "SET #h = :h", ConditionExpression: "attribute_exists(pk)", ExpressionAttributeNames: { "#h": "hidden" }, // HIDDEN is a reserved word
 ExpressionAttributeValues: { ":h": hidden } }));
    } catch (e) { if (this.#cond(e)) throw new NotFoundError(); throw e; }
  }
  async joinRaffle(code, who, rec) {
    try {
      await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: { pk: `LIVE#${code}`, sk: `R#${who}`, who, ...rec }, ConditionExpression: "attribute_not_exists(pk)" }));
      return { already: false };
    } catch (e) { if (this.#cond(e)) return { already: true }; throw e; }
  }
  async raffleEntries(code) { return (await this.#queryAll(`LIVE#${code}`, "R#")).map(({ who, name }) => ({ who, name })); }
  async addWinners(code, winners) {
    await this.doc.send(new this.lib.UpdateCommand({ TableName: this.table, Key: { pk: `LIVE#${code}`, sk: "META" }, UpdateExpression: "SET winners = list_append(if_not_exists(winners, :e), :w)", ExpressionAttributeValues: { ":w": winners, ":e": [] } }));
  }
  async counts(code) {
    const pk = `LIVE#${code}`;
    const [checkins, raffle, questions] = await Promise.all([this.#count(pk, "C#"), this.#count(pk, "R#"), this.#count(pk, "Q#")]);
    return { checkins, raffle, questions };
  }
  async addProposal(p) { await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: { pk: "PROPOSAL", sk: `${p.createdAt}#${p.id}`, ...p } })); }
  async listProposals() { return (await this.#queryAll("PROPOSAL", "", { ScanIndexForward: false })).map(({ pk, sk, ...p }) => p); }
}
