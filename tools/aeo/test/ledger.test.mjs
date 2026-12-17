import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Ledger, MemoryStore, FileStore, GitRefStore, emptyState, RefusedError, ConflictError } from "../ledger.mjs";
import { costMicro, maxRequestMicro, countSurchargeMicro, runnerBoundMicro } from "../pricing.mjs";
import { M, limits } from "./helpers.mjs";

/** Same ledger, amounts written in USD for readability; non-numbers pass through untouched. */
class UsdLedger extends Ledger {
  reserve(id, order, usd, fence) { return super.reserve(id, order, M(usd), fence); }
  settle(id, usd) { const r = super.settle(id, M(usd)); return r; }
  charge(usd, why) { return super.charge(M(usd), why); }
  remainingUsd() { return this.remainingMicro() / 1e6; }
}
const fresh = (over) => new UsdLedger(new MemoryStore(emptyState(limits(over))));
const budget = (l) => { const b = l.snapshot().budget; return [b.spentMicro / 1e6, b.reservedMicro / 1e6, b.locked]; };
const dir = (p) => mkdtempSync(join(tmpdir(), p));
const WORKER = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const run = promisify(execFile);
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("the reserve of 5 USD is never available", () => {
  const l = fresh();
  l.openOrder("a", "k");
  assert.equal(l.remainingUsd(), 45);
  assert.throws(() => l.reserve("r", "a", 45.01), RefusedError);
  l.reserve("r2", "a", 45);
  assert.equal(l.remainingUsd(), 0);
});
test("reservation is refused when the worst case does not fit", () => {
  const l = fresh({ capUsd: 10 });
  l.openOrder("a", "k");
  l.reserve("r1", "a", 4);
  assert.throws(() => l.reserve("r2", "a", 1.5), RefusedError);
});
test("F1 settle books the real cost and does not cap it", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("r1", "a", 4);
  assert.equal(l.settle("r1", 1.5).state, "settled");
  l.reserve("r2", "a", 4);
  const over = l.settle("r2", 9);
  assert.equal(over.state, "settled-overrun");
  assert.deepEqual(budget(l), [10.5, 0, true]);
  assert.throws(() => l.reserve("r3", "a", 1), /budget locked/);
});
for (const bad of [NaN, Infinity, -Infinity, -1, "2", null, undefined]) {
  test(`F1 settle with ${String(bad)} books the maximum and locks`, () => {
    const l = fresh();
    l.openOrder("a", "k");
    l.reserve("r1", "a", 4);
    assert.equal(l.settle("r1", bad).state, "settled-unknown-cost");
    assert.deepEqual(budget(l), [4, 0, true]);
  });
}
for (const bad of [NaN, Infinity, -1, 0, "4", null]) {
  test(`F1 reserve with ${String(bad)} is refused`, () => {
    const l = fresh();
    l.openOrder("a", "k");
    assert.throws(() => l.reserve("r", "a", bad), RefusedError);
    assert.deepEqual(budget(l), [0, 0, false]);
  });
}
test("F1 the lock is persistent and only lifted by a recorded act", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("r1", "a", 4);
  l.settle("r1", 9);
  l.setStatus("a", "aeo:failed");
  assert.throws(() => l.openOrder("b", "k2"), /budget locked/);
  l.unlockBudget("product-owner", "reviewed");
  assert.equal(l.openOrder("b", "k2").resumed, false);
  assert.match(l.snapshot().charges.at(-1).reason, /unlock by product-owner/);
});
test("F2 a reservation id can never be used twice, whatever its state", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("held", "a", 1);
  assert.throws(() => l.reserve("held", "a", 1), /already used/);
  l.reserve("settled", "a", 1); l.settle("settled", 0.5);
  assert.throws(() => l.reserve("settled", "a", 1), /already used/);
  l.reserve("aborted", "a", 1); l.abort("aborted");
  assert.throws(() => l.reserve("aborted", "a", 1), /already used/);
  l.reserve("released", "a", 1); l.abort("released", { requestSent: false });
  assert.throws(() => l.reserve("released", "a", 1), /already used/);
});
test("F2 settling twice is refused", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("r", "a", 4);
  l.settle("r", 1);
  assert.throws(() => l.settle("r", 1), RefusedError);
  assert.equal(budget(l)[0], 1);
});
test("F2 failing an order charges what is still held", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("r", "a", 4);
  l.setStatus("a", "aeo:failed");
  assert.deepEqual(budget(l), [4, 0, false]);
  assert.equal(l.snapshot().reservations.r.state, "reconciled-charged");
});
test("an aborted call is booked at its full maximum; a call that never left is released", () => {
  const l = fresh();
  l.openOrder("a", "k");
  l.reserve("r1", "a", 4); l.abort("r1");
  l.reserve("r2", "a", 4); l.abort("r2", { requestSent: false });
  assert.deepEqual(budget(l), [4, 0, false]);
});
test("F5 runner and setup costs count against the same budget", () => {
  const l = fresh({ capUsd: 10 });
  l.charge(3, "runner minutes");
  assert.equal(l.remainingUsd(), 2);
  assert.throws(() => l.charge(NaN, "x"), RefusedError);
  assert.equal(l.charge(3, "setup").locked, true);
});
test("F5 cost comes from the price table and trusted usage only", () => {
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 500000, output_tokens: 56000 }), 1_716_000);
  const oa = (o) => ({ input_tokens: 200000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40000, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 240000, ...o });
  assert.equal(costMicro("gpt-6.1-sol", oa()), 880_000, "0.40 + 0.40 USD plus the regional uplift");
  for (const bad of [null, "1.5", oa({ output_tokens: -1 }), oa({ total_tokens: 1 }), oa({ costUsd: 0 }), oa({ input_tokens_details: {} }), oa({ output_tokens_details: undefined }), { input_tokens: 1, output_tokens: 1 }]) {
    assert.equal(costMicro("gpt-6.1-sol", bad), null);
  }
  assert.equal(costMicro("unknown-model", oa()), null);
});
test("warning threshold is reported", () => {
  const l = fresh();
  l.openOrder("a", "k");
  assert.equal(l.reserve("r1", "a", 39).warn, false);
  assert.equal(l.reserve("r2", "a", 2).warn, true);
});
test("rework counter stops at the limit and lives only in the ledger", () => {
  const l = fresh();
  l.openOrder("a", "k");
  assert.deepEqual([l.nextCycle("a"), l.nextCycle("a"), l.nextCycle("a")], [1, 2, 3]);
  assert.throws(() => l.nextCycle("a"), RefusedError);
});
test("a second start of a running order and parallel orders are refused", () => {
  const l = fresh();
  l.openOrder("a", "k1");
  assert.throws(() => l.openOrder("a", "k1"), RefusedError);
  assert.throws(() => l.openOrder("a", "other"), RefusedError);
  assert.throws(() => l.openOrder("b", "k2"), RefusedError);
});
test("a finished order with the same key is a no-op; a failed one may be retried with a new attempt", () => {
  const l = fresh();
  l.openOrder("a", "k1");
  l.nextCycle("a");
  l.setStatus("a", "aeo:approved");
  assert.equal(l.openOrder("a", "k1").resumed, true);
  l.setStatus("a", "aeo:failed");
  const again = l.openOrder("a", "k1").order;
  assert.deepEqual([again.cycles, again.attempt], [1, 2]);
});
test("F3 memory store: stale writer loses the swap", () => {
  const store = new MemoryStore(emptyState());
  const stale = store.read();
  new Ledger(store).openOrder("a", "k1");
  assert.throws(() => store.write({ ...stale, version: 1 }, 0), ConflictError);
});
test("F3 file store: stale write refused, held lock fails closed, no temp file left", () => {
  const d = dir("aeo-ledger-");
  const path = join(d, "ledger.json");
  const l = new Ledger(new FileStore(path));
  l.openOrder("a", "k1");
  assert.throws(() => new FileStore(path).write(emptyState(), 0), ConflictError);
  writeFileSync(`${path}.lock`, "");
  assert.throws(() => new FileStore(path, undefined, { lockWaitMs: 50 }).write(emptyState(), 1), /lock not available/);
  assert.deepEqual(readdirSync(d).sort(), ["ledger.json", "ledger.json.lock"]);
});
test("F3 git ref store: history is linear and a stale writer is rejected", () => {
  const repo = dir("aeo-git-");
  git(repo, ["init", "-q", "--bare"]);
  const a = new GitRefStore(repo, { bootstrap: true }), b = new GitRefStore(repo, { bootstrap: true });
  const sa = a.read(), sb = b.read();
  a.write({ ...sa, version: 1 }, 0);
  assert.throws(() => b.write({ ...sb, version: 1 }, 0), ConflictError);
  new Ledger(new GitRefStore(repo)).openOrder("x", "k");
  assert.equal(git(repo, ["rev-list", "--count", "refs/heads/aeo-ledger"]), "2");
  assert.equal(git(repo, ["rev-list", "--merges", "--count", "refs/heads/aeo-ledger"]), "0");
});

// Real concurrent processes: 6 writers x 5 attempts for 10 available units.
const CAP = limits({ capUsd: 15, reserveUsd: 5, maxActiveOrders: 1 });
async function race(argsFor) {
  const outs = await Promise.all(Array.from({ length: 6 }, (_, i) => run(process.execPath, [WORKER, ...argsFor(`w${i}`)])));
  return outs.reduce((sum, o) => sum + Number(o.stdout.trim()), 0);
}
test("F3 file store under real concurrent processes: no lost update, no overspend", async () => {
  const path = join(dir("aeo-race-"), "ledger.json");
  new Ledger(new FileStore(path, emptyState(CAP))).openOrder("shared", "k");
  const granted = await race((name) => ["file", path, name, "5"]);
  const s = new FileStore(path).read();
  assert.equal(granted, 10);
  assert.deepEqual([s.budget.reservedMicro, s.counter, Object.keys(s.reservations).length], [10_000_000, 30, 10]);
});
test("F3 git ref store under real concurrent processes pushing to one remote, without force", async () => {
  const remote = dir("aeo-remote-");
  git(remote, ["init", "-q", "--bare"]);
  const clone = () => { const c = dir("aeo-clone-"); git(c, ["init", "-q"]); return c; };
  new Ledger(new GitRefStore(clone(), { remote, initial: emptyState(CAP), bootstrap: true })).openOrder("shared", "k");
  const granted = await race((name) => ["git", clone(), name, "5", remote]);
  const s = new GitRefStore(clone(), { remote }).read();
  assert.equal(granted, 10);
  assert.deepEqual([s.budget.reservedMicro, s.counter, Object.keys(s.reservations).length], [10_000_000, 30, 10]);
  assert.equal(git(remote, ["rev-list", "--count", "refs/heads/aeo-ledger"]), String(s.version), "one commit per accepted write");
  assert.equal(git(remote, ["rev-list", "--merges", "--count", "refs/heads/aeo-ledger"]), "0");
});
test("F3 git ref store: two writers with byte-identical content still conflict", () => {
  const repo = dir("aeo-git-");
  git(repo, ["init", "-q", "--bare"]);
  const a = new GitRefStore(repo, { bootstrap: true }), b = new GitRefStore(repo, { bootstrap: true });
  const sa = a.read(), sb = b.read();
  a.write({ ...sa, version: 1, counter: 1 }, 0);
  assert.throws(() => b.write({ ...sb, version: 1, counter: 1 }, 0), ConflictError);
});

// ---- Budget hardening ---------------------------------------------------------

test("B1 cost is integer micro-USD, each component rounded up, never down", () => {
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1 }), 14, "2 + 10, plus the regional uplift, rounded up");
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0 }), 0);
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1000, cache_creation_input_tokens: 1000 }), 6600, "cache at the dearest rate: (2000 + 4000) plus the uplift");
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 } }), null, "inconsistent cache detail");
  let sum = 0;
  for (let i = 0; i < 1000; i++) sum += costMicro("gpt-6.1-terra", { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1 });
  assert.equal(sum, 2000, "1000 tiny requests cost at least 1000 micro-USD, not 0 (each rounds up to 2 with the uplift)");
});
test("B2 the bound of a request rests on the provider's token count and covers the worst case", () => {
  const bound = maxRequestMicro("claude-sonnet-5-5", { inputTokens: 40_000, maxOutputTokens: 8000 });
  assert.equal(bound, 484_000, "(160,000 + 200,000 + 80,000) x 1.1: count at the dearest input rate, model input with a quarter on top, full output limit, uplift");
  assert.ok(bound >= costMicro("claude-sonnet-5-5", { input_tokens: 50_000, output_tokens: 8000 }) + countSurchargeMicro("claude-sonnet-5-5", 40_000), "covers the allowed input in full");
  for (const bad of [{ inputTokens: -1, maxOutputTokens: 1 }, { inputTokens: 0, maxOutputTokens: 1 }, { inputTokens: 1, maxOutputTokens: 0 }, { inputTokens: 1.5, maxOutputTokens: 1 }, { inputTokens: undefined, maxOutputTokens: 1 }, { inputTokens: 1, maxOutputTokens: 1, requests: 2 }]) {
    assert.equal(maxRequestMicro("claude-sonnet-5-5", bad), null);
  }
  assert.equal(maxRequestMicro("nope", { inputTokens: 1, maxOutputTokens: 1 }), null);
  assert.equal(countSurchargeMicro("gpt-6.1-sol", 1000), 2750);
  assert.equal(countSurchargeMicro("gpt-6.1-sol", NaN), null);
});
test("B6 runner minutes are bounded by job count and timeouts", () => {
  assert.equal(runnerBoundMicro({ jobs: 22, timeoutMinutes: 10, billed: true }), 1_320_000);
  assert.equal(runnerBoundMicro({ jobs: 22, timeoutMinutes: 10, billed: false }), 0);
  assert.equal(runnerBoundMicro({ jobs: -1, timeoutMinutes: 10, billed: true }), null);
});
test("B3 fractional amounts are refused instead of rounded", () => {
  const l = new Ledger(new MemoryStore(emptyState()));
  l.openOrder("a", "k");
  assert.throws(() => l.reserve("r", "a", 1.5), RefusedError);
  l.reserve("r", "a", 4_000_000);
  assert.equal(l.settle("r", 1_000_000.4).state, "settled-unknown-cost");
});
test("B4 a missing ledger is never initialised with a fresh budget", () => {
  const repo = dir("aeo-git-");
  git(repo, ["init", "-q", "--bare"]);
  assert.throws(() => new Ledger(new GitRefStore(repo)).openOrder("a", "k"), /ledger not found/);
  new Ledger(new GitRefStore(repo, { bootstrap: true })).charge(1_000_000, "setup");
  git(repo, ["update-ref", "-d", "refs/heads/aeo-ledger"]); // deleted
  assert.throws(() => new Ledger(new GitRefStore(repo)).snapshot(), /ledger not found/);
});
test("B4 a re-created ledger is detected by its genesis", () => {
  const repo = dir("aeo-git-");
  git(repo, ["init", "-q", "--bare"]);
  const first = new Ledger(new GitRefStore(repo, { bootstrap: true }));
  first.charge(30_000_000, "spent");
  const genesis = first.snapshot().genesis;
  git(repo, ["update-ref", "-d", "refs/heads/aeo-ledger"]);
  new Ledger(new GitRefStore(repo, { bootstrap: true })).charge(0, "fresh budget attempt");
  assert.throws(() => new Ledger(new GitRefStore(repo, { expectGenesis: genesis })).snapshot(), /genesis differs/);
});
test("B4 a rollback inside a run and a rewritten history are detected", () => {
  const repo = dir("aeo-git-");
  git(repo, ["init", "-q", "--bare"]);
  const l = new Ledger(new GitRefStore(repo, { bootstrap: true }));
  l.charge(1_000_000, "one");
  const early = git(repo, ["rev-parse", "refs/heads/aeo-ledger"]);
  l.charge(1_000_000, "two");
  const late = git(repo, ["rev-parse", "refs/heads/aeo-ledger"]);
  git(repo, ["update-ref", "refs/heads/aeo-ledger", early]); // reset to an older state
  assert.throws(() => new Ledger(new GitRefStore(repo, { notBefore: late })).snapshot(), /rolled back/);
  // history rewritten to a single commit that claims version 2
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, encoding: "utf8", input: git(repo, ["show", `${late}:ledger.json`]) }).trim();
  const tree = execFileSync("git", ["mktree"], { cwd: repo, encoding: "utf8", input: `100644 blob ${blob}\tledger.json\n` }).trim();
  const forged = git(repo, ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit-tree", tree, "-m", "forged"]);
  git(repo, ["update-ref", "refs/heads/aeo-ledger", forged]);
  assert.throws(() => new Ledger(new GitRefStore(repo)).snapshot(), /history does not match/);
});
test("B5 fencing: after recovery the old runner can no longer write", () => {
  const l = new Ledger(new MemoryStore(emptyState()));
  const fence = l.openOrder("a", "k").order.attempt;
  l.reserve("r1", "a", 4_000_000, fence);
  l.recoverOrder("a");
  assert.throws(() => l.setStatus("a", "aeo:approved", {}, fence), /fenced/);
  assert.throws(() => l.nextCycle("a", fence), /fenced/);
  assert.throws(() => l.reserve("r2", "a", 1_000_000, fence), RefusedError);
  assert.throws(() => l.settle("r1", 1), RefusedError, "its reservation was already charged in full");
  assert.equal(l.snapshot().budget.spentMicro, 4_000_000);
});

// ---- Correction of a booking made at the maximum ---------------------------------
test("C1 only a model request booked at its maximum for an unknown cost can be corrected, once, downwards", () => {
  const l = new Ledger(new MemoryStore(emptyState()));
  const fence = l.openOrder("a", "k").order.attempt;
  for (const id of ["known", "overrun", "aborted", "held", "unknown", "unknown-count"]) l.reserve(id, "a", 1_000_000, fence);
  l.settle("known", 5000, { outcome: "model-request-sent" });
  l.settle("overrun", 1_000_001, { outcome: "model-request-sent" });
  l.abort("aborted", { outcome: "model-request-possibly-sent" });
  l.settle("unknown", null, { outcome: "model-request-sent" });
  l.settle("unknown-count", null);
  for (const id of ["known", "overrun", "aborted", "held", "unknown-count"]) assert.throws(() => l.correctUnknownCost(id, 100, { by: "po", evidence: "e" }), /only a model request booked at its maximum/, id);
  const before = l.snapshot();
  const r = l.correctUnknownCost("unknown", 7000, { by: "po", evidence: "log of run 1" });
  assert.deepEqual(r, { bookedMicro: 1_000_000, correctedMicro: 7000, deltaMicro: -993_000, spentMicro: before.budget.spentMicro - 993_000, locked: true });
  const after = l.snapshot();
  assert.deepEqual(after.reservations, before.reservations);
  assert.deepEqual(after.corrections, [{ reservationId: "unknown", bookedMicro: 1_000_000, correctedMicro: 7000, deltaMicro: -993_000, by: "po", evidence: "log of run 1", version: after.version }]);
  assert.equal(Ledger.effectiveMicro(after, "unknown"), 7000);
  assert.equal(Ledger.effectiveMicro(after, "known"), 5000);
  assert.equal(Ledger.effectiveMicro(after, "held"), null);
  assert.throws(() => l.correctUnknownCost("unknown", 7000, { by: "po", evidence: "e" }), /already corrected/);
  // The sum of all bookings and corrections is the spent amount: nothing is lost and nothing counted twice.
  const sum = Object.keys(after.reservations).reduce((a, id) => a + (Ledger.effectiveMicro(after, id) ?? 0), 0) + after.charges.reduce((a, c) => a + c.micro, 0);
  assert.equal(sum, after.budget.spentMicro);
  assert.equal(after.budget.reservedMicro, 1_000_000, "the held reservation is untouched");
});
test("C2 unlocking is refused when nothing is locked and records which lock it lifted", () => {
  const l = new Ledger(new MemoryStore(emptyState()));
  assert.throws(() => l.unlockBudget("po", "nothing to do"), /not locked/);
  const fence = l.openOrder("a", "k").order.attempt;
  l.reserve("r", "a", 1_000_000, fence); l.settle("r", null, { outcome: "model-request-sent" });
  l.unlockBudget("po", "checked against the invoice");
  assert.deepEqual(l.snapshot().charges.at(-1), { micro: 0, reason: "unlock by po: checked against the invoice", lifted: "invalid cost reported for r" });
  assert.equal(l.snapshot().budget.locked, false);
});
