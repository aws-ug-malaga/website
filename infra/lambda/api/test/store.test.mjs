// DynamoStore against a fake client that enforces DynamoDB's rule: no empty strings in key conditions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DynamoStore } from "../store.mjs";

class Cmd { constructor(input) { this.input = input; } }
const lib = { GetCommand: class extends Cmd {}, PutCommand: class extends Cmd {}, QueryCommand: class extends Cmd {}, TransactWriteCommand: class extends Cmd {}, UpdateCommand: class extends Cmd {} };
const doc = {
  sent: [],
  async send(cmd) {
    this.sent.push(cmd.input);
    for (const w of ["hidden", "closed", "name", "count"]) if (new RegExp(`\\b${w}\\b`).test(cmd.input.UpdateExpression ?? "")) throw new Error(`ValidationException: reserved keyword: ${w}`);
    for (const v of Object.values(cmd.input.ExpressionAttributeValues ?? {})) if (v === "") throw new Error("ValidationException: empty string in key attribute");
    return { Items: [], Count: 0 };
  },
};

test("listing proposals never sends an empty key condition", async () => {
  const store = new DynamoStore({ doc, table: "t", lib });
  assert.deepEqual(await store.listProposals(), []);
  assert.equal(doc.sent.at(-1).KeyConditionExpression, "pk = :p");
});

test("prefixed queries still use begins_with", async () => {
  const store = new DynamoStore({ doc, table: "t", lib });
  await store.listQuestions("ABCDEF");
  assert.match(doc.sent.at(-1).KeyConditionExpression, /begins_with/);
});

test("updates alias DynamoDB reserved words", async () => {
  const store = new DynamoStore({ doc, table: "t", lib });
  await store.setHidden("ABCDEF", "q1", true);
  await store.closeLive("ABCDEF");
});
