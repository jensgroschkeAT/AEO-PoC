// The agent step in-process with stub models behind a counting transport:
// what reaches a provider, and when nothing may.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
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
  // The stub's answer has no final line feed; the stored answer has exactly one (see A-P1 below).
  assert.equal(readFileSync(join(w.work, "out/change.patch"), "utf8"), "PATCH\n");
  assert.deepEqual(dec(r.usage), A_OK.usage);
});

// ---- patch contract: what is stored is what is hashed -------------------------------
const sha = (b) => createHash("sha256").update(b).digest("hex");
const answer = (text) => reply(200, { ...A_OK, content: [{ type: "text", text }] });
const DIFF = "diff --git a/docs/aeo/poc/GLOSSARY.md b/docs/aeo/poc/GLOSSARY.md\nindex 1111111..2222222 100644\n--- a/docs/aeo/poc/GLOSSARY.md\n+++ b/docs/aeo/poc/GLOSSARY.md\n@@ -6 +6,2 @@\n - Verdict: x\n+- Kill switch: x";
test("A-P1 a developer answer without the final line feed is stored with exactly one; the digest is of the stored bytes", async () => {
  const w = world(); const r = await w.go(transport(A_CNT(), answer(DIFF)));
  const stored = readFileSync(join(w.work, "out/change.patch"));
  assert.equal(stored.toString("utf8"), `${DIFF}\n`);
  assert.deepEqual([r.ok, r.digest, r.normalized], ["true", sha(stored), "final line feed added"]);
  assert.notEqual(r.digest, sha(Buffer.from(DIFF)), "not the digest of what the model sent");
});
test("A-P2 a developer answer that already ends with a line feed is stored byte for byte", async () => {
  for (const text of [`${DIFF}\n`, `${DIFF}\n\n`, `${DIFF}\r\n`, ` \n${DIFF}\n`, "```diff\nx\n```\n"]) {
    const w = world(); const r = await w.go(transport(A_CNT(), answer(text)));
    const stored = readFileSync(join(w.work, "out/change.patch"));
    assert.equal(stored.toString("utf8"), text);
    assert.deepEqual([r.digest, r.normalized], [sha(stored), ""]);
  }
});
test("A-P3 nothing else is repaired: an empty or blank answer stays as it is, a verdict is never touched", async () => {
  for (const text of ["", "   ", "\t"]) {
    const w = world(); const r = await w.go(transport(A_CNT(), answer(text)));
    assert.equal(readFileSync(join(w.work, "out/change.patch"), "utf8"), text);
    assert.deepEqual([r.digest, r.normalized], [sha(Buffer.from(text)), ""]);
  }
  const w = world("review"); const f = transport(O_CNT(), reply(200, O_OK));
  const r = await w.go(f);
  const stored = readFileSync(join(w.work, "out/verdict.json"));
  assert.equal(stored.at(-1) === 0x0a, false, "the stub's verdict has no final line feed and gets none");
  assert.deepEqual([r.digest, r.normalized], [sha(stored), ""]);
});
test("A-P4 normalising sends nothing: still one count and one model request, the same usage and count", async () => {
  const a = world(), b = world();
  const fa = transport(A_CNT(), answer(DIFF)), fb = transport(A_CNT(), answer(`${DIFF}\n`));
  const ra = await a.go(fa), rb = await b.go(fb);
  assert.deepEqual([fa.seen.length, ra.usage, ra.counted, ra.sent], [fb.seen.length, rb.usage, rb.counted, rb.sent]);
  assert.equal(fa.seen.length, 2);
  assert.equal(ra.digest, rb.digest, "both end as the same stored patch");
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
  w = world(); f = transport(reply(200, { input_tokens: 900_000 })); // more tokens than the request has bytes: not a usable count
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.nosend, f.seen.length], ["false", "count", 1]);
  assert.ok(Number(r.counted) > 0 && Number(r.counted) < 900_000, "booked by the size of the request, not by the impossible count");
  w = world("develop", 0, { ANTHROPIC_API_KEY: "" }); f = transport();
  assert.deepEqual([(await w.go(f)).nosend, f.seen.length], ["no-key", 0]);
});
test("A10 transport failure after the count: treated as sent, nothing proven otherwise", async () => {
  const w = world(); const f = transport(A_CNT(), new Error("socket hang up"));
  const r = await w.go(f);
  assert.deepEqual([r.sent, r.ok, r.usage, f.seen.length], ["true", "false", "", 2]);
});

// ---- AEO-04b: between the token count and the model request ---------------------------------------
test("A11 a stop that arrives while the tokens are counted prevents the model request", async () => {
  for (const kind of ["develop", "review"]) {
    const w = world(kind); let asked = 0;
    const f = transport(kind === "develop" ? A_CNT() : O_CNT(), reply(200, kind === "develop" ? A_OK : O_OK));
    const r = await w.go(f, { stopRequested: () => ++asked > 1 }); // clear at the first look, set at the second
    assert.deepEqual([r.sent, r.ok, r.nosend, asked, f.seen.length], ["false", "false", "stop-after-count", 2, 1], kind);
    assert.ok(Number(r.counted) > 0, "the count is handed on so that it is booked");
  }
  const w = world(); let asked = 0;
  const f = transport(A_CNT(), reply(200, A_OK));
  const r = await w.go(f, { stopRequested: () => { if (++asked > 1) throw new Error("remote unreachable"); return false; } });
  assert.deepEqual([r.nosend, f.seen.length], ["stop-after-count", 1], "a signal that cannot be checked counts as set");
});
test("A12 a reservation or fence lost while the tokens are counted prevents the model request", async () => {
  const cases = {
    "reservation released": (w) => w.ledger.abort(w.rid, { requestSent: false }),
    "reservation charged by a recovery": (w) => w.ledger.abort(w.rid),
    "order taken over by a newer attempt": (w) => w.ledger.update((s) => { s.orders[ORDER.id].attempt += 1; }),
    "order no longer in the expected state": (w) => w.ledger.update((s) => { s.orders[ORDER.id].status = "aeo:stopped"; }),
    "order moved to another commit": (w) => w.ledger.update((s) => { s.orders[ORDER.id].headSha = "e".repeat(40); }),
    "budget locked": (w) => w.ledger.update((s) => { s.budget.locked = true; s.budget.lockReason = "test"; }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = world(); let reads = 0;
    const f = transport(A_CNT(), reply(200, A_OK));
    const r = await w.go(f, { readLedger: () => { if (++reads === 2) change(w); return w.ledger.snapshot(); } });
    assert.deepEqual([r.sent, r.nosend, reads, f.seen.length], ["false", "ledger-after-count", 2, 1], name);
  }
  const w = world(); let reads = 0;
  const f = transport(A_CNT(), reply(200, A_OK));
  const r = await w.go(f, { readLedger: () => { if (++reads === 2) throw new Error("fetch failed"); return w.ledger.snapshot(); } });
  assert.deepEqual([r.nosend, f.seen.length], ["ledger-after-count", 1], "a ledger that cannot be read counts as lost");
});
test("A13 nothing changes in between: both looks happen, then exactly one model request", async () => {
  const w = world(); let reads = 0, asked = 0;
  const f = transport(A_CNT(), reply(200, A_OK));
  const r = await w.go(f, { readLedger: () => { reads++; return w.ledger.snapshot(); }, stopRequested: () => { asked++; return false; } });
  assert.deepEqual([r.sent, r.ok, reads, asked, f.seen.length], ["true", "true", 2, 2, 2]);
});
test("A14 a broken contract is sent, not ok, and hands on usage that cannot be priced", async () => {
  const w = world("review");
  const r = await w.go(transport(O_CNT(), reply(200, { ...O_OK, service_tier: "priority" })));
  assert.deepEqual([r.sent, r.ok, Object.keys(dec(r.usage))], ["true", "false", ["untrusted"]]);
  const big = world("develop", 0, {}); // input far above the byte ceiling: nothing leaves, not even the count
  writeFileSync(join(big.tree, "docs/aeo/poc/GLOSSARY.md"), "x".repeat(10));
  const f = transport();
  const huge = await runAgent({ kind: "develop", env: big.env, root: ROOT, work: big.work, order: { ...ORDER, body: "b".repeat(300_000) }, policy: POLICY, fetchImpl: f, readLedger: () => big.ledger.snapshot(), stopRequested: () => false });
  assert.deepEqual([huge.sent, huge.nosend, huge.counted, f.seen.length], ["false", "input-limit", "", 0]);
});
