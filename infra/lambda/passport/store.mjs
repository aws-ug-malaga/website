// Passport storage: users, sign-in, stamp sessions and stamps.
// Two implementations with the same interface: DynamoStore (Lambda) and MemoryStore (tests, dev server).
//
// DynamoDB single table, pk/sk, TTL attribute `expiresAt` (epoch seconds):
//   USER#<uid>        PROFILE        { uid, name, email, avatar, githubLogin, builder, createdAt }
//   USER#<uid>        STAMP#<sid>    { sid, title, kind, at }                       one per user per session
//   EMAIL#<email>     LINK           { uid }                                        sign-in identities
//   GITHUB#<id>       LINK           { uid }
//   BUILDER#<id>      LINK           { uid }                                        a Builder Center profile links to one user
//   AUTH#<tokenHash>  SESSION        { uid, expiresAt }                             only the hash of the cookie is stored
//   OTP#<email>       CODE           { hash, attempts, expiresAt }
//   OTPRATE#<email>   <hour>         { n, expiresAt }
//   STAMPS            <createdAt>#<sid>  { sid, title, kind, code, opensAt, closesAt, createdBy, claims }
//   CLAIM#<code>      LINK           { sid, ref }   ref = the STAMPS sort key

export class ConflictError extends Error {}

const clone = (v) => (v == null ? v : structuredClone(v));

export class MemoryStore {
  constructor() { this.items = new Map(); }
  #k(pk, sk) { return `${pk}\u0000${sk}`; }
  get(pk, sk) { return clone(this.items.get(this.#k(pk, sk)) ?? null); }
  put(pk, sk, v) { this.items.set(this.#k(pk, sk), { ...clone(v), pk, sk }); }
  putNew(pk, sk, v) { if (this.items.has(this.#k(pk, sk))) throw new ConflictError(); this.put(pk, sk, v); }
  del(pk, sk) { this.items.delete(this.#k(pk, sk)); }
  query(pk, prefix = "") { return [...this.items.values()].filter((i) => i.pk === pk && i.sk.startsWith(prefix)).sort((a, b) => a.sk.localeCompare(b.sk)).map(clone); }
  update(pk, sk, fields) { const cur = this.items.get(this.#k(pk, sk)); if (!cur) throw new ConflictError(); Object.assign(cur, clone(fields)); }
  add(pk, sk, field, n) { const cur = this.items.get(this.#k(pk, sk)); if (cur) cur[field] = (cur[field] ?? 0) + n; return cur?.[field] ?? 0; }
  incr(pk, sk, field, expiresAt) { const cur = this.items.get(this.#k(pk, sk)) ?? { pk, sk, expiresAt }; cur[field] = (cur[field] ?? 0) + 1; this.items.set(this.#k(pk, sk), cur); return cur[field]; }

  async getItem(pk, sk) { return this.get(pk, sk); }
  async putItem(pk, sk, v) { this.put(pk, sk, v); }
  async putIfAbsent(pk, sk, v) { try { this.putNew(pk, sk, v); return true; } catch { return false; } }
  async deleteItem(pk, sk) { this.del(pk, sk); }
  async queryItems(pk, prefix) { return this.query(pk, prefix); }
  async updateItem(pk, sk, fields) { this.update(pk, sk, fields); }
  async addTo(pk, sk, field, n) { return this.add(pk, sk, field, n); }
  async increment(pk, sk, field, expiresAt) { return this.incr(pk, sk, field, expiresAt); }
}

export class DynamoStore {
  constructor(ddb, table, cmds) { this.ddb = ddb; this.table = table; this.c = cmds; }
  async getItem(pk, sk) {
    const out = await this.ddb.send(new this.c.GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }));
    return out.Item ?? null;
  }
  async putItem(pk, sk, v) { await this.ddb.send(new this.c.PutCommand({ TableName: this.table, Item: { ...v, pk, sk } })); }
  async putIfAbsent(pk, sk, v) {
    try {
      await this.ddb.send(new this.c.PutCommand({ TableName: this.table, Item: { ...v, pk, sk }, ConditionExpression: "attribute_not_exists(pk)" }));
      return true;
    } catch (e) {
      if (e.name === "ConditionalCheckFailedException") return false;
      throw e;
    }
  }
  async deleteItem(pk, sk) { await this.ddb.send(new this.c.DeleteCommand({ TableName: this.table, Key: { pk, sk } })); }
  async queryItems(pk, prefix = "") {
    const items = [];
    let ExclusiveStartKey;
    do {
      const out = await this.ddb.send(new this.c.QueryCommand({
        TableName: this.table,
        KeyConditionExpression: prefix ? "pk = :pk AND begins_with(sk, :p)" : "pk = :pk",
        ExpressionAttributeValues: prefix ? { ":pk": pk, ":p": prefix } : { ":pk": pk },
        ExclusiveStartKey,
      }));
      items.push(...(out.Items ?? []));
      ExclusiveStartKey = out.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  async updateItem(pk, sk, fields) {
    const names = {}, values = {}, sets = [], removes = [];
    Object.entries(fields).forEach(([k, v], i) => {
      names[`#f${i}`] = k;
      if (v === undefined) removes.push(`#f${i}`);
      else { values[`:v${i}`] = v; sets.push(`#f${i} = :v${i}`); }
    });
    const expr = [sets.length ? `SET ${sets.join(", ")}` : "", removes.length ? `REMOVE ${removes.join(", ")}` : ""].filter(Boolean).join(" ");
    try {
      await this.ddb.send(new this.c.UpdateCommand({
        TableName: this.table, Key: { pk, sk }, UpdateExpression: expr, ExpressionAttributeNames: names,
        ExpressionAttributeValues: Object.keys(values).length ? values : undefined, ConditionExpression: "attribute_exists(pk)",
      }));
    } catch (e) {
      if (e.name === "ConditionalCheckFailedException") throw new ConflictError();
      throw e;
    }
  }
  async addTo(pk, sk, field, n) {
    const out = await this.ddb.send(new this.c.UpdateCommand({
      TableName: this.table, Key: { pk, sk }, UpdateExpression: "ADD #f :n", ExpressionAttributeNames: { "#f": field },
      ExpressionAttributeValues: { ":n": n }, ConditionExpression: "attribute_exists(pk)", ReturnValues: "UPDATED_NEW",
    })).catch((e) => { if (e.name === "ConditionalCheckFailedException") return { Attributes: {} }; throw e; });
    return out.Attributes?.[field] ?? 0;
  }
  async increment(pk, sk, field, expiresAt) {
    const out = await this.ddb.send(new this.c.UpdateCommand({
      TableName: this.table, Key: { pk, sk }, UpdateExpression: "ADD #f :one SET expiresAt = if_not_exists(expiresAt, :e)",
      ExpressionAttributeNames: { "#f": field }, ExpressionAttributeValues: { ":one": 1, ":e": expiresAt }, ReturnValues: "UPDATED_NEW",
    }));
    return out.Attributes[field];
  }
}
