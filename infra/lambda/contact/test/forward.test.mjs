import { test } from "node:test";
import assert from "node:assert/strict";
import { forwardProposal, toProposal } from "../forward.mjs";

const form = { name: "Ana", email: "ana@example.org", title: "Migrando a ECS", summary: "Tres años de contenedores en producción.", length: "10 min (lightning)", language: "English", links: "https://example.org/slides" };

test("maps website talk fields onto the API proposal", () => {
  const p = toProposal(form, "es");
  assert.deepEqual([p.title, p.name, p.contact, p.format, p.lang, p.source], ["Migrando a ECS", "Ana", "ana@example.org", "lightning", "en", "web"]);
  assert.match(p.abstract, /^Tres años[\s\S]*Enlaces: https:\/\/example.org\/slides$/);
  assert.equal(toProposal({ ...form, length: "Workshop 2h", language: "" }, "en").format, "workshop");
  assert.equal(toProposal({ ...form, length: "30 min", language: "" }, "en").lang, "en", "falls back to the page language");
  assert.equal(toProposal({ ...form, length: "30 min", language: "Español" }, "en").format, "talk");
});

test("forward reports success only on 201", async () => {
  const calls = [];
  const fake = (status) => async (url, init) => { calls.push([url, JSON.parse(init.body)]); return { status, text: async () => "{}" }; };
  assert.equal(await forwardProposal("https://api.example/v1/", toProposal(form, "es"), fake(201)), true);
  assert.equal(calls[0][0], "https://api.example/v1/proposals");
  assert.equal(calls[0][1].source, "web");
  assert.equal(await forwardProposal("https://api.example/v1", toProposal(form, "es"), fake(400)), false);
  assert.equal(await forwardProposal("https://api.example/v1", toProposal(form, "es"), async () => { throw new Error("down"); }), false);
  assert.equal(await forwardProposal("", toProposal(form, "es")), false, "no URL configured -> old path");
});
