// The agent step in-process with stub models behind a counting transport:
// what reaches a provider, and when nothing may.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, MAX_MICRO } from "../agent.mjs";
import { Ledger, MemoryStore, emptyState } from "../ledger.mjs";
import { transport, reply, A_OK, O_OK } from "./stubs.mjs";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const ORDER = { id: "o1", title: "t", body: "b", acceptance: [], baseSha: "c".repeat(40) };
const POLICY = { allow: ["docs/aeo/poc/**"] };
const KEY = "k".repeat(16), SHA = "c".repeat(40), HEAD = "d".repeat(40);
const A_CNT = () => reply(200, { input_tokens: 1200 }), O_CNT = () => reply(200, { object: "response.input_tokens", input_tokens: 900 });
const dec = (s) => JSON.parse(Buffer.from(s, "base64").toString());

/** A ledger in the state the gate leaves behind for the given kind and cycle. */
function world(kind = "develop", cycle = 0, over = {}) {
  const ledger = new Ledger(new MemoryStore(emptyState()));
  const fence = ledger.openOrder(ORDER.id, KEY).order.attempt;
  ledger.update((s) => { Object.assign(s.orders[ORDER.id], { cycles: cycle, run: { codeSha: SHA, runId: "777" }, headSha: cycle > 0 || kind === "review" ? HEAD : null, findings: cycle > 0 ? ["a term is missing"] : [], cumulative: [{ status: "A", path: "docs/aeo/poc/GLOSSARY.md" }], status: kind === "develop" ? "running" : "aeo:in-review" }); });
  const rid = `${KEY}:a${fence}:${kind}:${cycle}`;
  ledger.reserve(rid, ORDER.id, MAX_MICRO[kind], fence, { runId: "777", runAttempt: "1", kind, cycle });
  const tree = mkdtempSync(join(tmpdir(), "aeo-tree-"));
  mkdirSync(join(tree, "docs/aeo/poc"), { recursive: true });
  writeFileSync(join(tree, "docs/aeo/poc/GLOSSARY.md"), "# Glossary\n\n- Order: x\n- Policy: x\n- Ledger: x\n- Verdict: x\n");
  writeFileSync(join(tree, "docs/aeo/poc/NOTE.md"), "not part of the order\n");
  const env = { AEO_MODE: "real", AEO_ENABLED: "true", AEO_KEY: KEY, AEO_FENCE: String(fence), AEO_RID: rid, AEO_CYCLE: String(cycle), AEO_GRANT: `777:1:${kind}:${cycle}:${rid}`,
    GITHUB_RUN_ID: "777", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: SHA, ANTHROPIC_API_KEY: "ka", OPENAI_API_KEY: "ko", AEO_AGENT_TREE: tree, AEO_AGENT_TREE_SHA: HEAD, ...over };
  const work = mkdtempSync(join(tmpdir(), "aeo-work-"));
  const go = (fetchImpl, more = {}) => runAgent({ kind, env, root: ROOT, work, order: ORDER, policy: POLICY, fetchImpl, readLedger: () => ledger.snapshot(), stopRequested: () => false, ...more });
  return { ledger, env, work, go, fence, rid, tree };
}

test("A1 develop: count, then exactly one model request; answer stored as a file", async () => {
  const w = world(); const f = transport(A_CNT(), reply(200, A_OK));
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.ok, r.counted, f.seen.length], ["true", "true", "1200", 2]);
  assert.equal(readFileSync(join(w.work, "out/change.patch"), "utf8"), "PATCH");
  assert.deepEqual(dec(r.usage), A_OK.usage);
});
test("A2 a re-run of the agent job reaches no provider (run attempt 2, missing, or odd)", async () => {
  for (const attempt of ["2", "", undefined, "01", "1 ", "one"]) {
    const w = world("develop", 0, { GITHUB_RUN_ATTEMPT: attempt }); const f = transport(A_CNT(), reply(200, A_OK));
    const r = await w.go(f);
    assert.deepEqual([r.sent, r.nosend, f.seen.length], ["false", "rerun", 0], `attempt ${attempt}`);
  }
});
test("A3 a permission from another run, kind, cycle or reservation is refused", async () => {
  for (const over of [{ AEO_GRANT: "778:1:develop:0:x" }, { GITHUB_RUN_ID: "778" }, { AEO_CYCLE: "1" }, { AEO_RID: "other" }, { AEO_GRANT: "" }, { AEO_FENCE: "9" }]) {
    const w = world("develop", 0, over); const f = transport(A_CNT(), reply(200, A_OK));
    const r = await w.go(f);
    assert.equal(r.sent, "false", JSON.stringify(over));
    assert.equal(f.seen.length, 0);
  }
});
test("A4 no held reservation, no request: settled, released, recovered, locked, unreadable ledger", async () => {
  const cases = [
    (w) => w.ledger.settle(w.rid, 1),
    (w) => w.ledger.abort(w.rid, { requestSent: false }),
    (w) => w.ledger.recoverOrder(ORDER.id), // an old agent job after recovery
    (w) => w.ledger.setStatus(ORDER.id, "aeo:stopped"),
    (w) => w.ledger.update((s) => { s.budget.locked = true; }),
    (w) => w.ledger.update((s) => { s.reservations[w.rid].meta.runId = "1"; }),
    (w) => w.ledger.update((s) => { s.orders[ORDER.id].run.codeSha = "e".repeat(40); }),
  ];
  for (const [i, prepare] of cases.entries()) {
    const w = world(); prepare(w); const f = transport(A_CNT(), reply(200, A_OK));
    const r = await w.go(f);
    assert.deepEqual([r.sent, r.nosend, f.seen.length], ["false", "ledger", 0], `case ${i}`);
  }
  const w = world(); const f = transport(A_CNT(), reply(200, A_OK));
  const r = await w.go(f, { readLedger: () => { throw new Error("ledger not found"); } });
  assert.deepEqual([r.nosend, f.seen.length], ["ledger", 0]);
});
test("A5 stop: switch off at job start, live stop signal set, or signal not checkable", async () => {
  for (const [over, more] of [[{ AEO_ENABLED: "false" }, {}], [{ AEO_ENABLED: "" }, {}], [{}, { stopRequested: () => true }], [{}, { stopRequested: () => { throw new Error("network"); } }], [{}, { stopRequested: () => undefined }]]) {
    const w = world("develop", 0, over); const f = transport(A_CNT(), reply(200, A_OK));
    const r = await w.go(f, more);
    assert.deepEqual([r.sent, r.nosend, f.seen.length], ["false", "kill-switch", 0]);
  }
});
test("A6 rework: the developer sees the last reviewed tree and the findings, not the original tree", async () => {
  const w = world("develop", 1); const f = transport(A_CNT(), reply(200, A_OK));
  await w.go(f);
  const sent = JSON.parse(JSON.parse(f.seen[1].init.body).messages[0].content);
  assert.deepEqual(sent.findings, ["a term is missing"]);
  assert.ok(sent.files.some((x) => x.path === "docs/aeo/poc/GLOSSARY.md" && x.content.includes("- Verdict: x")), "content of the reviewed head");
  const stale = world("develop", 1, { AEO_AGENT_TREE_SHA: "e".repeat(40) }); const g = transport(A_CNT(), reply(200, A_OK));
  assert.deepEqual([(await stale.go(g)).nosend, g.seen.length], ["ledger", 0], "a tree that is not the reviewed head is refused");
});
test("A7 review: the reviewer gets the whole change of the order against the base, bound to the head", async () => {
  const w = world("review", 0); const f = transport(O_CNT(), reply(200, O_OK));
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.ok, f.seen.length], ["true", "true", 2]);
  const sent = JSON.parse(JSON.parse(f.seen[1].init.body).input);
  assert.equal(sent.reviewedSha, HEAD);
  assert.deepEqual(sent.files.map((x) => x.path), ["docs/aeo/poc/GLOSSARY.md"], "exactly the files changed against the base");
  const stale = world("review", 0, { AEO_AGENT_TREE_SHA: "e".repeat(40) }); const g = transport(O_CNT(), reply(200, O_OK));
  assert.equal((await stale.go(g)).sent, "false");
  assert.equal(g.seen.length, 0);
});
test("A8 incomplete answer: sent, not ok, real usage handed over; no file content", async () => {
  const w = world(); const cut = { ...A_OK, stop_reason: "max_tokens" };
  const r = await w.go(transport(A_CNT(), reply(200, cut)));
  assert.deepEqual([r.sent, r.ok, r.counted], ["true", "false", "1200"]);
  assert.deepEqual(dec(r.usage), cut.usage);
  assert.equal(readFileSync(join(w.work, "out/change.patch"), "utf8"), "");
});
test("A9 failed count or exceeded bound: proven no model request, count recorded where known", async () => {
  let w = world(); let f = transport(reply(500, { error: { type: "api_error" } }));
  assert.deepEqual([(await w.go(f)).nosend, f.seen.length], ["count", 1]);
  w = world(); f = transport(reply(200, { input_tokens: 900_000 }));
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.nosend, r.counted, f.seen.length], ["false", "bound", "900000", 1]);
  w = world("develop", 0, { ANTHROPIC_API_KEY: "" }); f = transport();
  assert.deepEqual([(await w.go(f)).nosend, f.seen.length], ["no-key", 0]);
});
test("A10 transport failure after the count: treated as sent, nothing proven otherwise", async () => {
  const w = world(); const f = transport(A_CNT(), new Error("socket hang up"));
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.ok, r.usage, f.seen.length], ["true", "false", "", 2]);
});
