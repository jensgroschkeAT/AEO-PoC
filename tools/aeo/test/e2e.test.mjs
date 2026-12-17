// End-to-end over the real step runner (tools/aeo/run.mjs): every step is its
// own process on a "fresh runner", the state repository (ledger branch, agent
// branch, stop signal) is a separate bare repository reached by push, as in
// the workflow. Models are mocked inside the runner; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, GitRefStore } from "../ledger.mjs";
import { createHash } from "node:crypto";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RUN = join(ROOT, "tools/aeo/run.mjs");
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const HEAD = git(ROOT, ["rev-parse", "HEAD"]);
const PO = "product-owner";
let runCounter = 1000;
const SCOPED_URL = "aeo-scoped://state"; // an address git can resolve only with the state directory's configuration

function world(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aeo-e2e-"));
  const remote = join(dir, "state.git");
  mkdirSync(remote); git(remote, ["init", "-q", "--bare"]);
  git(remote, ["config", "receive.shallowUpdate", "true"]); // a CI checkout is shallow; the real remote already has the history
  const w = {
    dir, remote, n: 0, log: [],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, AEO_MODE: "mock", AEO_ENABLED: "true", AEO_ALLOWED_STARTERS: PO, AEO_MOCK_BOOTSTRAP: "true", AEO_RUNNER_BILLED: "false",
      AEO_STATE_REMOTE: remote, AEO_LEDGER_BRANCH: "aeo-ledger", AEO_ORDER: "poc-glossary", AEO_SCENARIO: "approve",
      GITHUB_EVENT_NAME: "pull_request", GITHUB_ACTOR: PO, GITHUB_TRIGGERING_ACTOR: PO, GITHUB_SHA: HEAD, GITHUB_RUN_ID: String(++runCounter), GITHUB_RUN_ATTEMPT: "1", ...over,
    },
  };
  w.scoped = over.AEO_STATE_REMOTE === SCOPED_URL;
  w.step = (name, kind, extra = {}) => {
    const work = join(dir, `job-${++w.n}`);
    const outFile = join(work, "outputs");
    mkdirSync(work, { recursive: true }); writeFileSync(outFile, "");
    // As in the dispatched workflow: access to the remote exists only in the configuration of this job's
    // state directory. Here the "access" is the rule that resolves the remote's address at all.
    const scoped = w.scoped ? { AEO_LEDGER_DIR: join(work, "ledger") } : {};
    if (w.scoped) { mkdirSync(scoped.AEO_LEDGER_DIR); git(scoped.AEO_LEDGER_DIR, ["init", "-q", "--bare"]); git(scoped.AEO_LEDGER_DIR, ["config", `url.${remote}.insteadOf`, SCOPED_URL]); }
    const r = spawnSync(process.execPath, [RUN, name, ...(kind ? [kind] : [])], { cwd: work, encoding: "utf8", env: { ...w.env, AEO_WORK: work, AEO_OUT: outFile, ...scoped, ...extra } });
    const o = Object.fromEntries(readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    w.log.push(`${name}${kind ? " " + kind : ""}: ${r.status} ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
    if (existsSync(join(work, "scratch"))) { try { git(ROOT, ["worktree", "remove", "--force", join(work, "scratch")]); } catch { /* gone */ } }
    for (const b of git(ROOT, ["branch", "--list", "aeo/*", "--format=%(refname:short)"]).split("\n").filter((x) => /^aeo\/[0-9a-f]{16}$/.test(x))) git(ROOT, ["branch", "-D", "-q", b]);
    return { status: r.status, out: o, text: r.stdout + r.stderr, work };
  };
  const peekDir = () => { const d = mkdtempSync(join(tmpdir(), "aeo-peek-")); git(d, ["init", "-q", "--bare"]); return d; };
  w.direct = () => new Ledger(new GitRefStore(peekDir(), { remote }));
  w.peek = () => w.direct().snapshot();
  w.stop = () => git(remote, ["update-ref", "refs/heads/aeo-stop", git(remote, ["rev-parse", "refs/heads/aeo-ledger"])]); // the product owner creates the stop branch
  w.show = (ref, path) => git(remote, ["show", `${ref}:${path}`]);
  return w;
}
const baseOf = (a) => ({ AEO_KEY: a.out.key, AEO_FENCE: a.out.fence, AEO_LEDGER_GENESIS: a.out.genesis, AEO_MOCK_BOOTSTRAP: "false" });
const fromAgent = (x, rid, dir) => ({ AEO_RID: rid, AEO_SENT: x.out.sent, AEO_NOSEND: x.out.nosend, AEO_OK: x.out.ok, AEO_USAGE: x.out.usage, AEO_COUNTED: x.out.counted, AEO_DIGEST: x.out.digest, AEO_ERROR: x.out.error, AEO_IN: dir });
const forAgent = (base, g) => ({ ...base, AEO_RID: g.out.rid, AEO_CYCLE: g.out.cycle, AEO_GRANT: g.out.grant });

/** Mirrors the workflow: authorize, then up to four cycles, then finalize. */
function drive(w, hooks = {}) {
  const a = w.step("authorize");
  if (a.out.next !== "RUN") return { next: a.out.next ?? "REFUSED", a };
  const base = baseOf(a);
  let tip = a.out.tip, next = "REWORK", last;
  for (let cycle = 0; cycle < 4 && next === "REWORK"; cycle++) {
    const T = () => ({ ...base, AEO_LEDGER_TIP: tip });
    const seq = (r) => { last = r; if (r.out.tip) tip = r.out.tip; return r.status === 0; };
    const g1 = w.step("gate", "develop", T()); if (!seq(g1)) return { next: g1.out.next ?? "ERROR", last };
    hooks.beforeDevelop?.(w, cycle);
    const d = w.step("agent", "develop", { ...forAgent(base, g1), ...(hooks.developEnv?.(cycle) ?? {}) });
    const inDir = join(w.dir, `in-${w.n}`); mkdirSync(inDir);
    cpSync(join(d.work, "out/change.patch"), join(inDir, "change.patch"));
    hooks.afterDevelop?.(w, inDir, base, d, g1);
    const p = w.step("publish", null, { ...T(), ...fromAgent(d, g1.out.rid, inDir), ...(hooks.publishEnv?.(d) ?? {}) }); if (!seq(p)) return { next: p.out.next ?? "ERROR", last };
    const g2 = w.step("gate", "review", T()); if (!seq(g2)) return { next: g2.out.next ?? "ERROR", last };
    hooks.beforeReview?.(w, cycle);
    const r = w.step("agent", "review", forAgent(base, g2));
    const inV = join(w.dir, `in-${w.n}`); mkdirSync(inV);
    cpSync(join(r.work, "out/verdict.json"), join(inV, "verdict.json"));
    const v = w.step("verdict", null, { ...T(), ...fromAgent(r, g2.out.rid, inV) }); if (!seq(v)) return { next: v.out.next ?? "ERROR", last };
    next = v.out.next;
  }
  const f = w.step("finalize", null, { AEO_LEDGER_GENESIS: base.AEO_LEDGER_GENESIS });
  return { next, state: f.out.state, base, tip };
}
const money = (w) => { const s = w.peek(); return [s.budget.spentMicro, s.budget.reservedMicro, s.budget.locked, Object.keys(s.reservations).length]; };
const order = (w) => w.peek().orders["poc-glossary"];
const TARGET = "docs/aeo/poc/GLOSSARY.md";

test("E1 approve: one cycle; only the target file on the agent branch; working repository untouched", () => {
  const w = world();
  const r = drive(w);
  assert.deepEqual([r.next, r.state], ["APPROVED", "aeo:approved"], w.log.join("\n"));
  assert.deepEqual(money(w), [2_596_000, 0, false, 2]);
  const o = order(w);
  assert.deepEqual([o.merge.wouldMerge, o.cumulative, o.reviewedSha], [false, [{ status: "A", path: TARGET }], o.headSha]);
  assert.match(w.show(o.branch, TARGET), /Kill switch/);
  assert.equal(/aeo\/[0-9a-f]{16}/.test(git(ROOT, ["branch", "--list", "aeo/*"])), false);
});
test("E2 real rework: the second patch edits the reviewed file on the reviewed head", () => {
  const w = world({ AEO_SCENARIO: "rework" });
  const r = drive(w);
  assert.equal(r.next, "APPROVED", w.log.join("\n"));
  const o = order(w);
  assert.equal(o.cycles, 1);
  assert.deepEqual(o.cumulative, [{ status: "A", path: TARGET }], "still exactly one file against the base");
  assert.equal(git(w.remote, ["rev-list", "--count", `${HEAD}..${o.branch}`]), "2", "two commits, the second on top of the first");
  assert.match(w.show(o.branch, TARGET), /- Kill switch/);
  assert.doesNotMatch(w.show(`${o.branch}~1`, TARGET), /Kill switch/);
  assert.deepEqual(money(w), [5_192_000, 0, false, 4]);
});
test("E2b a lenient reviewer cannot approve what the order's own check rejects", () => {
  const w = world({ AEO_SCENARIO: "lenient-reviewer" });
  const r = drive(w);
  assert.equal(r.next, "APPROVED", w.log.join("\n"));
  assert.equal(order(w).cycles, 1, "the missing term forced one rework although the reviewer said APPROVE");
  assert.ok(w.log.some((l) => /rework requested/.test(l)));
});
test("E2c a second file inside the policy but outside the order is refused", () => {
  const w = world({ AEO_SCENARIO: "extra-file" });
  assert.equal(drive(w).next, "FAILED");
  assert.match(order(w).reason, /the order allows exactly docs\/aeo\/poc\/GLOSSARY\.md/);
  assert.equal(git(w.remote, ["for-each-ref", "refs/heads/aeo/"]), "", "nothing was published");
});
test("E3 reject escalates", () => {
  const w = world({ AEO_SCENARIO: "reject" });
  assert.equal(drive(w).next, "ESCALATED");
  assert.equal(order(w).status, "aeo:escalated");
});
test("E4 endless rework stops after three cycles and escalates", () => {
  const w = world({ AEO_SCENARIO: "rework-limit" });
  const r = drive(w);
  assert.equal(r.next, "ESCALATED", w.log.join("\n"));
  assert.equal(order(w).cycles, 3);
  assert.deepEqual(money(w), [10_384_000, 0, false, 8]);
});
test("E5 patch outside the policy fails; the model call stays charged", () => {
  const w = world({ AEO_SCENARIO: "bad-path" });
  assert.equal(drive(w).next, "FAILED");
  assert.match(order(w).reason, /protected directory/);
  assert.deepEqual(money(w), [1_716_000, 0, false, 1]);
});
test("E6 tampered artefact: digest mismatch, extra file, symlink", () => {
  let w = world({ AEO_SCENARIO: "tamper" });
  assert.equal(drive(w).next, "FAILED"); assert.match(order(w).reason, /digest mismatch/);
  w = world();
  assert.equal(drive(w, { afterDevelop: (_, d) => writeFileSync(join(d, "extra.sh"), "#!/bin/sh") }).next, "FAILED");
  assert.match(order(w).reason, /exactly one file/);
  w = world();
  assert.equal(drive(w, { afterDevelop: (_, d) => { rmSync(join(d, "change.patch")); symlinkSync("/etc/passwd", join(d, "change.patch")); } }).next, "FAILED");
  assert.match(order(w).reason, /not a regular file/);
});
test("E7 cost overrun locks the budget; the next start is refused", () => {
  const w = world({ AEO_SCENARIO: "overrun" });
  assert.equal(drive(w).next, "FAILED");
  assert.deepEqual(money(w).slice(0, 3), [7_700_000, 0, true]);
  w.env.AEO_SCENARIO = "approve"; w.env.AEO_MOCK_BOOTSTRAP = "false"; w.env.GITHUB_RUN_ID = "next";
  assert.equal(drive(w).next, "REFUSED");
});
test("E8 a free-text verdict fails the order", () => {
  const w = world({ AEO_SCENARIO: "bad-verdict" });
  assert.equal(drive(w).next, "FAILED");
  assert.match(order(w).reason, /verdict is not JSON/);
});
test("E9 stop: switch off at start; live stop signal set after the reservation stops the call in the same run", () => {
  let w = world({ AEO_ENABLED: "false" });
  assert.equal(drive(w).next, "STOPPED");
  w = world();
  const r = drive(w, { beforeDevelop: (x) => x.stop() }); // AEO_ENABLED stays "true" for every job of this run
  assert.equal(r.next, "STOPPED", w.log.join("\n"));
  assert.ok(w.log.some((l) => /agent develop: 0 .*no request \(kill-switch\)/.test(l)), w.log.join("\n"));
  assert.deepEqual(money(w), [0, 0, false, 1], "reservation released, nothing spent");
  assert.equal(order(w).status, "aeo:stopped");
  w = world();
  assert.equal(drive(w, { beforeReview: (x) => x.stop() }).next, "STOPPED");
  assert.deepEqual(money(w).slice(0, 2), [1_716_000, 0], "the development call stays charged, the review call never happened");
});
test("E10 re-run: neither the gate nor the agent job can act a second time", () => {
  const w = world();
  const a = w.step("authorize"); const base = baseOf(a);
  const g = w.step("gate", "develop", base);
  // GitHub re-runs a single job with the outputs of the earlier attempt and a higher run attempt.
  const again = w.step("agent", "develop", { ...forAgent(base, g), GITHUB_RUN_ATTEMPT: "2" });
  assert.deepEqual([again.out.sent, again.out.nosend], ["false", "rerun"]);
  const noAttempt = w.step("agent", "develop", { ...forAgent(base, g), GITHUB_RUN_ATTEMPT: "" });
  assert.equal(noAttempt.out.nosend, "rerun");
  const gateAgain = w.step("gate", "develop", { ...base, GITHUB_RUN_ATTEMPT: "2" });
  assert.equal(gateAgain.status, 1);
  assert.equal(order(w).status, "aeo:failed", "fail closed");
  assert.deepEqual(money(w).slice(0, 2), [4_000_000, 0], "the held reservation is charged in full");
  assert.equal(w.step("authorize", null, { GITHUB_RUN_ATTEMPT: "2" }).out.next, "REFUSED");
});
test("E10b missing or contradictory agent outputs are never taken as proof that nothing was sent", () => {
  for (const tweak of [{ AEO_SENT: "" }, { AEO_SENT: "false", AEO_NOSEND: "" }, { AEO_SENT: "false", AEO_NOSEND: "because" }, { AEO_SENT: "maybe" }]) {
    const w = world();
    const r = drive(w, { publishEnv: () => tweak });
    assert.equal(r.next, "FAILED", JSON.stringify(tweak));
    assert.deepEqual(money(w).slice(0, 2), [4_000_000, 0], JSON.stringify(tweak));
  }
  const w = world(); // sent, but the usage did not arrive
  assert.equal(drive(w, { publishEnv: () => ({ AEO_USAGE: "" }) }).next, "FAILED");
  assert.deepEqual(money(w).slice(0, 3), [4_000_000, 0, true]);
});
test("E11 stale run: another commit or another run id is refused", () => {
  for (const over of [{ GITHUB_SHA: "0".repeat(40) }, { GITHUB_RUN_ID: "another-run" }]) {
    const w = world();
    const a = w.step("authorize");
    const r = w.step("gate", "develop", { ...baseOf(a), ...over });
    assert.equal(r.status, 1);
    assert.match(r.text, /content or approval changed|stale run/);
    assert.equal(money(w)[3], 0);
  }
});
test("E12 ledger deleted during the run: no new budget, the run stops, the agent sends nothing", () => {
  const w = world();
  const a = w.step("authorize"); const base = baseOf(a);
  const g = w.step("gate", "develop", base);
  git(w.remote, ["update-ref", "-d", "refs/heads/aeo-ledger"]);
  assert.equal(w.step("agent", "develop", forAgent(base, g)).out.nosend, "ledger");
  const r = w.step("gate", "review", base);
  assert.equal(r.status, 1);
  assert.match(r.text, /ledger not found/);
  assert.equal(git(w.remote, ["for-each-ref"]), "");
});
test("E13 ledger rolled back during the run is detected", () => {
  const w = world();
  const a = w.step("authorize"); const base = baseOf(a);
  const g = w.step("gate", "develop", { ...base, AEO_LEDGER_TIP: a.out.tip });
  git(w.remote, ["update-ref", "refs/heads/aeo-ledger", a.out.tip]);
  assert.match(w.step("gate", "review", { ...base, AEO_LEDGER_TIP: g.out.tip }).text, /rolled back/);
});
test("E14 recovery: only for a proven-ended run, charges in full, fences the old run, calls no model", () => {
  const w = world({ GITHUB_EVENT_NAME: "workflow_dispatch" });
  const a = w.step("authorize"); const base = baseOf(a);
  const g = w.step("gate", "develop", base);
  const rec = (extra) => w.step("recover", null, { AEO_LEDGER_GENESIS: a.out.genesis, AEO_MOCK_BOOTSTRAP: "false", GITHUB_RUN_ID: "recovery-run", ...extra });
  assert.match(rec({ AEO_OLD_RUN_ID: w.env.GITHUB_RUN_ID, AEO_OLD_RUN_STATUS: "in_progress" }).text, /not proven to have ended/);
  assert.match(rec({ AEO_OLD_RUN_ID: "wrong", AEO_OLD_RUN_STATUS: "completed" }).text, /not proven to have ended/);
  assert.equal(rec({ AEO_OLD_RUN_ID: w.env.GITHUB_RUN_ID, AEO_OLD_RUN_STATUS: "completed" }).status, 0);
  assert.deepEqual(money(w).slice(0, 2), [4_000_000, 0]);
  const late = w.step("agent", "develop", forAgent(base, g)); // the old agent job wakes up after recovery
  assert.deepEqual([late.out.sent, late.out.nosend], ["false", "ledger"]);
  assert.match(w.step("gate", "review", base).text, /fenced/);
});
test("E15 budget exhausted: the reservation is refused before any call; runner minutes are booked up front", () => {
  let w = world();
  const a = w.step("authorize");
  w.direct().charge(42_000_000, "earlier runs");
  assert.equal(w.step("gate", "develop", baseOf(a)).out.next, "FAILED");
  assert.match(order(w).reason, /budget: needs 4000000, remaining 3000000/);
  w = world({ AEO_RUNNER_BILLED: "" }); // billed unless stated otherwise
  w.step("authorize");
  assert.deepEqual([money(w)[0], w.peek().charges.at(-1).reason.startsWith("runner bound")], [1_320_000, true]);
});
test("E16 identity: foreign starter, foreign re-run, foreign trigger", () => {
  for (const over of [{ GITHUB_ACTOR: "intruder", GITHUB_TRIGGERING_ACTOR: "intruder" }, { GITHUB_TRIGGERING_ACTOR: "someone-who-clicked-re-run" }, { GITHUB_EVENT_NAME: "issue_comment" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "pull_request_target" }, { GITHUB_EVENT_NAME: "schedule" }]) {
    const w = world(over);
    assert.equal(w.step("authorize").status, 1, JSON.stringify(over));
    assert.equal(git(w.remote, ["for-each-ref"]), "", "no ledger is created by a refused start");
  }
});
test("E17 parallel and repeated starts", () => {
  const w = world();
  w.step("authorize");
  w.env.AEO_MOCK_BOOTSTRAP = "false";
  assert.equal(w.step("authorize").out.next, "REFUSED", "second start while running");
  const done = world();
  drive(done);
  done.env.AEO_MOCK_BOOTSTRAP = "false";
  assert.equal(done.step("authorize").out.next, "NOOP", "same order, same content, already approved");
  assert.equal(money(done)[3], 2);
});
const REAL = { AEO_MODE: "real", GITHUB_EVENT_NAME: "workflow_dispatch", AEO_DEFAULT_BRANCH: "main", GITHUB_REF: "refs/heads/main", AEO_APPROVED_SHA: HEAD, AEO_MOCK_BOOTSTRAP: "false" };
test("E18 real mode: only by dispatch, on the default branch, at the released commit, with the recorded ledger", () => {
  assert.match(world({ ...REAL, GITHUB_EVENT_NAME: "pull_request" }).step("authorize").text, /real mode needs workflow_dispatch/);
  assert.match(world({ ...REAL, GITHUB_REF: "refs/heads/feature" }).step("authorize").text, /only on the default branch/);
  assert.match(world({ ...REAL, GITHUB_REF: "refs/tags/main" }).step("authorize").text, /only on the default branch/);
  assert.match(world({ ...REAL, AEO_APPROVED_SHA: "f".repeat(40) }).step("authorize").text, /not the released one/);
  assert.match(world({ ...REAL, AEO_APPROVED_SHA: "" }).step("authorize").text, /not the released one/);
  assert.match(world(REAL).step("authorize").text, /needs the recorded ledger genesis/);
  assert.match(world({ ...REAL, AEO_LEDGER_GENESIS: "abc" }).step("authorize").text, /ledger not found/);
});
test("E18b bootstrap happens once: not twice, not after a deletion, not once a genesis was recorded", () => {
  const w = world(REAL);
  const b = w.step("bootstrap");
  assert.equal(b.status, 0, b.text);
  assert.match(w.step("bootstrap").text, /already exists/);
  git(w.remote, ["update-ref", "-d", "refs/heads/aeo-ledger"]); // deleted by mistake or on purpose
  assert.match(w.step("bootstrap", null, { AEO_LEDGER_GENESIS_RECORDED: b.out.genesis }).text, /never created again/);
  assert.equal(git(w.remote, ["for-each-ref"]), "");
  // someone re-creates it without the guard: the recorded genesis exposes it
  w.step("bootstrap");
  assert.match(w.step("authorize", null, { AEO_LEDGER_GENESIS: b.out.genesis }).text, /genesis differs/);
});
test("E18c real run without API key: nothing is sent, nothing is spent", () => {
  const w = world(REAL);
  const b = w.step("bootstrap");
  w.env.AEO_LEDGER_GENESIS = b.out.genesis;
  const r = drive(w);
  assert.equal(r.next, "FAILED", w.log.join("\n"));
  assert.match(order(w).reason, /develop request was not sent \(no-key\)/);
  assert.deepEqual(money(w), [0, 0, false, 1]);
});
test("E19 real mode accepts only the released policy and only orders with exact target files", () => {
  const src = JSON.parse(readFileSync(join(ROOT, "tools/aeo/orders/poc-glossary.json"), "utf8"));
  const tmp = (id, change) => { const f = join(ROOT, `tools/aeo/orders/${id}.json`); writeFileSync(f, JSON.stringify({ ...src, id, ...change })); return f; };
  const a = tmp("e2e-other-policy", { policy: "docs-general" }), b = tmp("e2e-no-expect", { expect: undefined });
  try {
    assert.match(world({ ...REAL, AEO_LEDGER_GENESIS: "x", AEO_ORDER: "e2e-other-policy" }).step("authorize").text, /not released for real runs/);
    assert.match(world({ ...REAL, AEO_LEDGER_GENESIS: "x", AEO_ORDER: "e2e-no-expect" }).step("authorize").text, /exact target files/);
  } finally { rmSync(a); rmSync(b); }
});
test("E20 state artefact for the pull-request mock: restores ledger and agent branch, refuses anything odd", () => {
  const w = world();
  drive(w);
  const pack = w.step("state-out");
  const copy = (name) => { const d = join(w.dir, name); cpSync(join(pack.work, "state"), d, { recursive: true }); return d; };
  const restored = join(w.dir, "restored.git");
  assert.equal(w.step("state-in", null, { AEO_STATE_REMOTE: restored, AEO_IN: copy("in-ok") }).status, 0);
  assert.equal(git(restored, ["rev-parse", "refs/heads/aeo-ledger"]), git(w.remote, ["rev-parse", "refs/heads/aeo-ledger"]));
  assert.match(git(restored, ["for-each-ref", "--format=%(refname)"]), /refs\/heads\/aeo\/[0-9a-f]{16}/);
  const again = w.step("state-out", null, { AEO_STATE_REMOTE: restored });
  assert.equal(again.status, 0, "a restored state can be handed on again");
  let bad = copy("in-extra"); writeFileSync(join(bad, "run.sh"), "#!/bin/sh");
  assert.equal(w.step("state-in", null, { AEO_STATE_REMOTE: join(w.dir, "x1.git"), AEO_IN: bad }).status, 1);
  bad = copy("in-link"); rmSync(join(bad, "state.bundle")); symlinkSync("/etc/passwd", join(bad, "state.bundle"));
  assert.equal(w.step("state-in", null, { AEO_STATE_REMOTE: join(w.dir, "x2.git"), AEO_IN: bad }).status, 1);
  bad = copy("in-shallow"); writeFileSync(join(bad, "state.shallow"), "../../etc/passwd\n");
  assert.equal(w.step("state-in", null, { AEO_STATE_REMOTE: join(w.dir, "x3.git"), AEO_IN: bad }).status, 1);
});

// ---- publisher access (dispatch run failed at the push of the agent branch) ---------------------
test("E26 the remote is reachable only from the job's state directory: approve and rework still publish", () => {
  // Without that directory's configuration the address does not resolve at all, as an unauthenticated push does not.
  assert.throws(() => git(ROOT, ["ls-remote", SCOPED_URL]));
  for (const [scenario, commits, spent] of [["approve", "1", 2_596_000], ["rework", "2", 5_192_000]]) {
    const w = world({ AEO_STATE_REMOTE: SCOPED_URL, AEO_SCENARIO: scenario });
    const r = drive(w);
    assert.deepEqual([r.next, r.state], ["APPROVED", "aeo:approved"], w.log.join("\n"));
    const o = order(w);
    assert.equal(git(w.remote, ["rev-parse", `refs/heads/${o.branch}`]), o.headSha, "the validated commit is on the remote");
    assert.equal(git(w.remote, ["rev-list", "--count", `${HEAD}..${o.branch}`]), commits);
    assert.deepEqual(o.cumulative, [{ status: "A", path: TARGET }]);
    assert.deepEqual(money(w), [spent, 0, false, scenario === "approve" ? 2 : 4]);
    assert.deepEqual(git(w.remote, ["for-each-ref", "--format=%(refname)"]).split("\n").sort(), ["refs/heads/aeo-ledger", `refs/heads/${o.branch}`], "nothing but the ledger and the agent branch reaches the remote");
  }
});
test("E27 a failed push is recorded with git's own message, without anything credential-like", () => {
  const FAKE = "gh" + "s_" + "0a1B2c3D4e".repeat(4); // token-shaped, assembled here so that no such literal is in the file
  const w = world({ AEO_STATE_REMOTE: SCOPED_URL });
  const r = drive(w, { publishEnv: () => { // the remote refuses the agent branch, as a server does for a push it does not accept
    writeFileSync(join(w.remote, "hooks", "pre-receive"), `#!/bin/sh\nwhile read o n r; do case \"$r\" in refs/heads/aeo/*) echo \"refused: no permission for $r (token ${FAKE})\" >&2; exit 1;; esac; done\n`, { mode: 0o755 });
    return {};
  } });
  assert.equal(r.next, "FAILED", w.log.join("\n"));
  const o = order(w);
  assert.equal(o.status, "aeo:failed");
  assert.match(o.reason, /^publish \(push the agent branch\): /);
  assert.doesNotMatch(o.reason, /^publish \(push the agent branch\): Command failed/, "git's message, not only the command line");
  assert.match(o.reason, /refused: no permission for refs\/heads\/aeo\//);
  assert.equal(o.reason.includes(FAKE) || o.reason.includes(FAKE.slice(4)), false);
  assert.equal(o.reason.length <= 340, true);
  assert.deepEqual(money(w).slice(1), [0, false, 1], "development is settled, nothing stays reserved");
});

// ---- AEO-04b: settlement keeps "nothing sent", "count sent" and "model request sent" apart ---------
test("E28 a count that failed or may have been sent is never booked as free", () => {
  const settleWith = (outputs) => { const w = world(); const r = drive(w, { publishEnv: () => ({ AEO_OK: "false", AEO_USAGE: "", AEO_DIGEST: "", ...outputs }) }); return { w, r, o: order(w), res: Object.values(w.peek().reservations)[0], charges: w.peek().charges }; };
  // Count failed, and the agent handed on the request size as its upper bound: that amount is booked.
  let t = settleWith({ AEO_SENT: "false", AEO_NOSEND: "count", AEO_COUNTED: "60000", AEO_ERROR: "token count failed: timeout, request aborted" });
  assert.deepEqual([t.r.next, t.o.status, t.res.state, t.res.outcome], ["FAILED", "aeo:failed", "released", "count-possibly-sent"]);
  assert.deepEqual(money(t.w).slice(0, 3), [264_000, 0, false], "60,000 tokens at the dearest input rate plus the uplift");
  assert.match(t.charges.at(-1).reason, /token count possibly sent, no model request \(count\)/);
  // Count failed and no usable size arrived: nothing proves a smaller amount, the reservation is booked in full.
  for (const counted of ["", "many", "-5", "1e9", "9999999999", "2000001", " 60000"]) {
    t = settleWith({ AEO_SENT: "false", AEO_NOSEND: "count", AEO_COUNTED: counted });
    assert.deepEqual([t.r.next, t.res.state, t.res.outcome, ...money(t.w).slice(0, 2)], ["FAILED", "aborted-charged", "count-unknown-size", 4_000_000, 0], JSON.stringify(counted));
  }
  // The count succeeded, the model request was stopped by the bound, the ceiling or a lost reservation.
  for (const nosend of ["bound", "input-limit-count", "ledger-after-count"]) {
    t = settleWith({ AEO_SENT: "false", AEO_NOSEND: nosend, AEO_COUNTED: "1200" });
    assert.deepEqual([t.r.next, t.o.status, t.res.state, t.res.outcome, ...money(t.w).slice(0, 3)], ["FAILED", "aeo:failed", "released", "count-sent", 5280, 0, false], nosend);
  }
});
test("E29 a stop between count and model request ends the order as stopped; the count stays booked", () => {
  const w = world();
  const r = drive(w, { publishEnv: () => ({ AEO_SENT: "false", AEO_OK: "false", AEO_NOSEND: "stop-after-count", AEO_COUNTED: "1200", AEO_USAGE: "", AEO_DIGEST: "", AEO_ERROR: "stop signal is set or could not be checked" }) });
  const res = Object.values(w.peek().reservations)[0];
  assert.deepEqual([r.next, order(w).status, res.state, res.outcome], ["STOPPED", "aeo:stopped", "released", "count-sent"]);
  assert.deepEqual(money(w).slice(0, 3), [5280, 0, false]);
});
test("E30 nothing sent at all is released without a booking, whatever else the outputs claim", () => {
  for (const nosend of ["no-key", "input-limit", "grant", "ledger"]) {
    const w = world();
    const r = drive(w, { publishEnv: () => ({ AEO_SENT: "false", AEO_OK: "false", AEO_NOSEND: nosend, AEO_COUNTED: "50000", AEO_USAGE: "", AEO_DIGEST: "" }) });
    const res = Object.values(w.peek().reservations)[0];
    assert.deepEqual([r.next, res.state, res.outcome, ...money(w).slice(0, 2)], ["FAILED", "released", "nothing-sent", 0, 0], nosend);
  }
});
test("E31 usage that cannot be priced books the whole reservation and locks the budget", () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  for (const usage of [{ untrusted: "served by an unexpected service tier" }, { input_tokens: 9_007_199_254_740_991, output_tokens: 1 }, { input_tokens: 1, output_tokens: 1, service_tier: "priority" }]) {
    const w = world();
    const r = drive(w, { publishEnv: () => ({ AEO_USAGE: b64(usage) }) });
    const res = Object.values(w.peek().reservations)[0];
    assert.deepEqual([r.next, res.state, res.outcome, ...money(w).slice(0, 3)], ["FAILED", "settled-unknown-cost", "model-request-sent", 4_000_000, 0, true], JSON.stringify(usage));
  }
});

// ---- AEO-05b: usage contract and recovery of a lock ------------------------------
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
/** Usage and count of the first real development request, as that run reported them. */
const FIRST_USAGE = { input_tokens: 762, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 676, output_tokens_details: { thinking_tokens: 377 }, service_tier: "standard", inference_geo: "global", speed: "standard" };
const FIRST_COUNTED = "762", FIRST_MICRO = 12_466;

test("E32 the usage of the first real request settles at its real cost and locks nothing", () => {
  const w = world();
  const r = drive(w, { publishEnv: () => ({ AEO_USAGE: b64(FIRST_USAGE), AEO_COUNTED: FIRST_COUNTED }) });
  const res = Object.values(w.peek().reservations)[0];
  assert.deepEqual([res.state, res.outcome, res.actualMicro, w.peek().budget.locked], ["settled", "model-request-sent", FIRST_MICRO, false], w.log.join("\n"));
  assert.equal(r.next, "APPROVED", w.log.join("\n"));
  // Fast mode is not a standard rate: the same usage at another speed books the reservation and locks, and the log says why.
  const w2 = world();
  const r2 = drive(w2, { publishEnv: () => ({ AEO_USAGE: b64({ ...FIRST_USAGE, speed: "fast" }), AEO_COUNTED: FIRST_COUNTED }) });
  assert.deepEqual([r2.next, ...money(w2).slice(0, 3)], ["FAILED", 4_000_000, 0, true]);
  assert.match(w2.log.join("\n"), /budget locked after develop/);
  assert.match(r2.last.text, /develop usage not priced: speed is not standard/);
});

const OLD_REPO = "example-owner/example-repo";
const PUBLISH_LOG = readFileSync(fileURLToPath(new URL("./fixtures/old-run-publish-job.txt", import.meta.url)));
let logDirs = 0;
/** Writes a directory of fetched job logs with its list, as fetchOldRunLogs does. */
function oldRunLogs(base, { runId, repo = OLD_REPO, status = "completed", logs = [[11, "authorize", Buffer.from("2026-12-17T09:59:00.0000000Z start\n")], [154212751782, "publish", PUBLISH_LOG]], tamper } = {}) {
  const dir = join(base, `old-run-logs-${++logDirs}`);
  mkdirSync(dir);
  const jobs = logs.map(([id, name, bytes]) => { writeFileSync(join(dir, `job-${id}.log`), bytes); return { id, name, conclusion: "failure", bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), file: `job-${id}.log` }; });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ repo, runId, status, conclusion: "failure", jobs }));
  tamper?.(dir);
  return dir;
}

/** The real ledger as the first real run left it: one model request booked at its maximum, the budget locked. */
function lockedWorld() {
  const w = world(REAL);
  const b = w.step("bootstrap");
  w.env.AEO_LEDGER_GENESIS = b.out.genesis;
  const oldRun = "50026243855", rid = "83773e68ac03da9e:a1:develop:0";
  const l = w.direct();
  const fence = l.openOrder("poc-glossary", "83773e68ac03da9e", { maxCycles: 1 }).order.attempt;
  l.setStatus("poc-glossary", "running", { run: { runId: oldRun, mode: "real" } }, fence);
  l.reserve(rid, "poc-glossary", 4_000_000, fence, { runId: oldRun, runAttempt: "1", kind: "develop", cycle: 0 });
  l.settle(rid, null, { outcome: "model-request-sent" });
  l.setStatus("poc-glossary", "aeo:failed", { reason: "budget locked after develop" }, fence);
  // The job logs of the ended run as the step "old-run-logs" leaves them: the real publish log and one other job.
  const logsDir = (over = {}) => oldRunLogs(w.dir, { runId: oldRun, ...over });
  const proof = { AEO_RID: rid, AEO_OLD_RUN_ID: oldRun, AEO_OLD_RUN_LOGS: logsDir(), AEO_USAGE: b64(FIRST_USAGE), AEO_COUNTED: FIRST_COUNTED, GITHUB_REPOSITORY: OLD_REPO, GITHUB_RUN_ID: "maintenance" };
  const history = () => git(w.remote, ["rev-list", "refs/heads/aeo-ledger"]).split("\n");
  return { w, rid, oldRun, proof, history, logsDir };
}

test("E33 correction: shows first, writes only on confirmation, appends, changes no earlier booking and does not unlock", () => {
  const { w, rid, proof, history, logsDir } = lockedWorld();
  const before = w.peek(), commits = history();
  assert.deepEqual([before.budget.spentMicro, before.budget.locked, before.reservations[rid].state], [4_000_000, true, "settled-unknown-cost"]);
  // Without confirmation: the amount is shown, nothing is written.
  const show = w.step("correct", null, proof);
  assert.equal(show.status, 0, show.text);
  assert.match(show.text, /booked 4000000 micro-USD \(settled-unknown-cost\); priced now: 9113 model request \+ 3353 token count = 12466 micro-USD/);
  assert.match(show.text, /nothing written\. To book the correction, start again with confirm=12466/);
  assert.deepEqual(w.peek(), before);
  // Everything that is not exactly this case is refused, and nothing is written.
  for (const [over, why] of [[{ AEO_CONFIRM: "12465" }, /confirm does not match/], [{ AEO_CONFIRM: "1" }, /confirm does not match/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: join(w.dir, "nothing-here") }, /no evidence: the logs of the ended run were not fetched/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: logsDir({ status: "in_progress" }) }, /not proven to have ended/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: logsDir({ runId: "1" }) }, /not those of the run this reservation was made in/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_ID: "1" }, /not those of the run this reservation was made in/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: logsDir({ repo: "someone/else" }) }, /from another repository/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: logsDir({ logs: [[11, "authorize", Buffer.from("2026-12-17T09:59:00.0000000Z start\n")]] }) }, /were fetched \(1 job log\(s\)\), but none shows this usage/],
    [{ AEO_CONFIRM: "12466", AEO_OLD_RUN_LOGS: logsDir({ tamper: (d) => writeFileSync(join(d, "job-154212751782.log"), "changed") }) }, /no evidence: log of job 154212751782 is not the file that was fetched/],
    [{ AEO_CONFIRM: "12466", AEO_COUNTED: "763" }, /but none shows this usage and this count/],
    [{ AEO_CONFIRM: "12466", AEO_RID: "83773e68ac03da9e:a1:review:0" }, /unknown reservation/], [{ AEO_CONFIRM: "12466", AEO_ORDER: "other-order" }, /does not belong to this order/],
    [{ AEO_CONFIRM: "12466", AEO_COUNTED: "" }, /usage and the count/], [{ AEO_CONFIRM: "12466", AEO_USAGE: "not base64 !" }, /usage and the count/],
    // A usage the old run did not report is refused before it is priced, whatever it says.
    [{ AEO_USAGE: b64({ ...FIRST_USAGE, speed: "fast" }) }, /but none shows this usage and this count/], [{ AEO_USAGE: b64({ input_tokens: 1, output_tokens: 1 }) }, /but none shows this usage/],
    [{ AEO_CONFIRM: "12466", GITHUB_EVENT_NAME: "pull_request" }, /real mode needs workflow_dispatch/], [{ AEO_CONFIRM: "12466", GITHUB_ACTOR: "stranger" }, /not an authorised starter/],
    [{ AEO_CONFIRM: "12466", AEO_APPROVED_SHA: "f".repeat(40) }, /not the released one/], [{ AEO_CONFIRM: "12466", AEO_MODE: "mock" }, /real ledger only/]]) {
    const r = w.step("correct", null, { ...proof, ...over });
    assert.notEqual(r.status, 0, JSON.stringify(over));
    assert.match(r.text, why, JSON.stringify(over));
  }
  assert.deepEqual([w.peek(), history()], [before, commits], "no refused attempt wrote anything");
  // The confirmed correction: one new version on top of the old ones.
  const done = w.step("correct", null, { ...proof, AEO_CONFIRM: "12466" });
  assert.equal(done.status, 0, done.text);
  assert.match(done.text, /corrected: -3987534 micro-USD; spent is now 12466 micro-USD; budget locked: true/);
  const after = w.peek();
  assert.deepEqual(after.reservations, before.reservations, "the booking itself is untouched");
  assert.deepEqual([after.charges, after.orders], [before.charges, before.orders]);
  assert.deepEqual([after.budget.spentMicro, after.budget.reservedMicro, after.budget.locked, after.budget.lockReason], [12_466, 0, true, before.budget.lockReason]);
  assert.equal(after.corrections.length, 1);
  const c = after.corrections[0];
  assert.deepEqual([c.reservationId, c.bookedMicro, c.correctedMicro, c.deltaMicro, c.by, c.version], [rid, 4_000_000, 12_466, -3_987_534, PO, after.version]);
  assert.match(c.evidence, /^run 50026243855 job 154212751782 log sha256 [0-9a-f]{64}; usage sha256 [0-9a-f]{64}; count 762; priced by [0-9a-f]{12}$/);
  assert.ok(c.evidence.includes(createHash("sha256").update(PUBLISH_LOG).digest("hex")), "the correction names the very log it rests on");
  assert.match(done.text, /evidence: job 154212751782 of run 50026243855 reports this reservation, usage and count/);
  assert.equal(Ledger.effectiveMicro(after, rid), 12_466);
  assert.deepEqual(history().slice(1), commits, "every earlier version is still there, in the same order");
  assert.equal(after.version, before.version + 1);
  // Once only.
  assert.match(w.step("correct", null, { ...proof, AEO_CONFIRM: "12466" }).text, /already corrected/);
  // Still locked: no new run, whatever was corrected.
  assert.match(w.step("authorize", null, { GITHUB_RUN_ID: "next-run" }).text, /refused: budget locked/);
});

test("E34 unlock: a separate, confirmed and recorded act; afterwards a new run can start and the history is complete", () => {
  const { w, rid, proof, history } = lockedWorld();
  const un = (over = {}) => w.step("unlock", null, { GITHUB_RUN_ID: "maintenance-2", ...over });
  // Before any correction the open booking is named.
  const show = un();
  assert.equal(show.status, 0, show.text);
  assert.match(show.text, new RegExp(`locked: invalid cost reported for ${rid}; spent 4000000 micro-USD, reserved 0; bookings at the maximum without a correction: ${rid}`));
  assert.match(show.text, /nothing written\. To unlock, start again with confirm=4000000 and a note/);
  assert.equal(w.step("correct", null, { ...proof, AEO_CONFIRM: "12466" }).status, 0);
  const before = w.peek(), commits = history();
  assert.match(un().text, /spent 12466 micro-USD, reserved 0; bookings at the maximum without a correction: none/);
  for (const [over, why] of [[{ AEO_CONFIRM: "4000000", AEO_NOTE: "compared with the provider's cost page" }, /confirm does not match the spent amount/],
    [{ AEO_CONFIRM: "12466" }, /note of at least 20 characters/], [{ AEO_CONFIRM: "12466", AEO_NOTE: "ok" }, /note of at least 20 characters/],
    [{ AEO_CONFIRM: "12466", AEO_NOTE: "compared with the provider's cost page", GITHUB_TRIGGERING_ACTOR: "stranger" }, /not an authorised starter/],
    [{ AEO_CONFIRM: "12466", AEO_NOTE: "compared with the provider's cost page", GITHUB_EVENT_NAME: "pull_request" }, /real mode needs workflow_dispatch/],
    [{ AEO_CONFIRM: "12466", AEO_NOTE: "compared with the provider's cost page", AEO_MODE: "mock" }, /real ledger only/]]) {
    const r = un(over);
    assert.notEqual(r.status, 0, JSON.stringify(over));
    assert.match(r.text, why, JSON.stringify(over));
  }
  assert.deepEqual([w.peek(), history()], [before, commits]);
  const done = un({ AEO_CONFIRM: "12466", AEO_NOTE: "compared with the provider's cost page: 0.01 USD" });
  assert.equal(done.status, 0, done.text);
  const after = w.peek();
  assert.deepEqual([after.budget.locked, after.budget.lockReason, after.budget.spentMicro], [false, null, 12_466]);
  assert.deepEqual(after.charges.at(-1), { micro: 0, reason: `unlock by ${PO}: compared with the provider's cost page: 0.01 USD`, lifted: `invalid cost reported for ${rid}` });
  assert.deepEqual([after.reservations, after.corrections], [before.reservations, before.corrections]);
  assert.deepEqual(history().slice(1), commits);
  assert.match(un({ AEO_CONFIRM: "12466", AEO_NOTE: "compared with the provider's cost page" }).text, /the budget is not locked/);
  // The ledger still passes its own integrity check (one commit per version, no merges), and a new run is authorised.
  const a = w.step("authorize", null, { GITHUB_RUN_ID: "next-run" });
  assert.equal(a.out.next, "RUN", a.text);
  assert.equal(order(w).attempt, 2);
  assert.equal(w.peek().reservations[rid].state, "settled-unknown-cost", "the first booking keeps its state for good");
});

test("E35 a lock that is the budget itself cannot be lifted, and a correction never raises a booking", () => {
  const { w, rid, proof } = lockedWorld();
  const l = w.direct();
  assert.throws(() => l.correctUnknownCost(rid, 4_000_001, { by: PO, evidence: "x" }), /not above what was booked/);
  for (const bad of [0, -1, 1.5, "12466", null, NaN]) assert.throws(() => l.correctUnknownCost(rid, bad, { by: PO, evidence: "x" }), /positive integer/, String(bad));
  assert.throws(() => l.correctUnknownCost(rid, 12_466, { by: "", evidence: "x" }), /name and its evidence/);
  assert.throws(() => l.correctUnknownCost(rid, 12_466, { by: PO }), /name and its evidence/);
  assert.throws(() => l.correctUnknownCost("nope", 1, { by: PO, evidence: "x" }), /unknown reservation/);
  l.charge(41_500_000, "spend up to the usable budget and beyond");
  assert.match(w.step("unlock", null, { AEO_CONFIRM: "45500000", AEO_NOTE: "an attempt to lift a lock that is the budget", GITHUB_RUN_ID: "m" }).text, /spend exceeds the usable budget; it cannot be unlocked/);
  assert.equal(w.peek().budget.locked, true);
  assert.equal(w.step("correct", null, { ...proof, AEO_CONFIRM: "12466" }).status, 0, "a correction is still possible and may bring the spend back under the limit");
});

test("E36 fetching the logs of an old run: same gates as every maintenance step; a failed fetch is said plainly and leaves no evidence", () => {
  const { w, proof } = lockedWorld();
  const before = w.peek();
  const dir = join(w.dir, "fetched");
  const step = (over = {}) => w.step("old-run-logs", null, { AEO_OLD_RUN_ID: "50026243855", AEO_OLD_RUN_LOGS: dir, GITHUB_REPOSITORY: OLD_REPO, GITHUB_RUN_ID: "maintenance", ...over });
  for (const [over, why] of [[{}, /could not fetch the logs of run 50026243855: no token to read the old run with/], [{ AEO_READ_TOKEN: "t", AEO_OLD_RUN_ID: "50026243855; id" }, /could not fetch the logs of run 50026243855; id: old_run_id must be a number/],
    [{ AEO_READ_TOKEN: "t", AEO_OLD_RUN_ID: "" }, /old_run_id must be a number/], [{ AEO_READ_TOKEN: "t", GITHUB_REPOSITORY: "" }, /repository name not usable/],
    [{ AEO_READ_TOKEN: "t", GITHUB_EVENT_NAME: "pull_request" }, /real mode needs workflow_dispatch/], [{ AEO_READ_TOKEN: "t", GITHUB_ACTOR: "stranger" }, /not an authorised starter/], [{ AEO_READ_TOKEN: "t", AEO_APPROVED_SHA: "f".repeat(40) }, /not the released one/]]) {
    const r = step(over);
    assert.notEqual(r.status, 0, JSON.stringify(over));
    assert.match(r.text, why, JSON.stringify(over));
  }
  assert.equal(existsSync(dir), false, "nothing was written");
  // Without fetched logs the correction has no evidence - it does not fall back to anything.
  const c = w.step("correct", null, { ...proof, AEO_OLD_RUN_LOGS: dir, AEO_CONFIRM: "12466" });
  assert.match(c.text, /no evidence: the logs of the ended run were not fetched \(step old-run-logs did not run or failed\)/);
  assert.deepEqual(w.peek(), before, "the ledger is untouched");
});

test("E37 a developer answer without the final line feed runs through: stored normalised, digest of the stored file, published, reviewed, approved - at the same cost", () => {
  const plain = world(); const p = drive(plain);
  const w = world({ AEO_SCENARIO: "no-final-lf" });
  let stored, digest, devLog;
  const r = drive(w, { afterDevelop: (_, inDir, __, d) => { stored = readFileSync(join(inDir, "change.patch")); digest = d.out.digest; devLog = d.text; assert.equal("normalized" in d.out, false, "not a job output"); } });
  assert.deepEqual([r.next, r.state], ["APPROVED", "aeo:approved"], w.log.join("\n"));
  assert.equal(stored.at(-1), 0x0a);
  assert.notEqual(stored.at(-2), 0x0a, "exactly one line feed was added");
  assert.equal(createHash("sha256").update(stored).digest("hex"), digest, "artefact and digest are the same bytes");
  assert.match(devLog, /develop: the answer was normalised before it was stored: final line feed added/);
  // The review saw the published commit; the result is the same file as in the plain run.
  const o = order(w), ref = order(plain);
  assert.deepEqual([o.cumulative, o.reviewedSha], [[{ status: "A", path: TARGET }], o.headSha]);
  assert.equal(w.show(o.branch, TARGET), plain.show(ref.branch, TARGET));
  // Budget and bookings are those of the plain run: nothing was sent twice, nothing is free.
  assert.deepEqual(money(w), money(plain));
  assert.deepEqual(money(w), [2_596_000, 0, false, 2]);
  assert.equal(p.next, "APPROVED");
});

test("E38 the publisher repairs nothing: an artefact without the final line feed is refused by the validator, by name, and the model call stays charged", () => {
  const w = world();
  let raw;
  const r = drive(w, {
    afterDevelop: (_, inDir) => { const f = join(inDir, "change.patch"); raw = readFileSync(f, "utf8").replace(/\n$/, ""); writeFileSync(f, raw); },
    publishEnv: () => ({ AEO_DIGEST: createHash("sha256").update(raw).digest("hex") }),
  });
  assert.equal(r.next, "FAILED", w.log.join("\n"));
  assert.match(order(w).reason, /patch rejected: line \d+: the last line does not end with a line feed/);
  assert.equal(/corrupt patch/.test(order(w).reason), false, "git was not asked");
  const [spent, reserved, locked] = money(w);
  assert.deepEqual([spent > 0, reserved, locked], [true, 0, false]);
  // Without the matching digest it is the digest check that stops it, as before.
  const w2 = world();
  assert.equal(drive(w2, { afterDevelop: (_, inDir) => { const f = join(inDir, "change.patch"); writeFileSync(f, readFileSync(f, "utf8").replace(/\n$/, "")); } }).next, "FAILED");
  assert.match(order(w2).reason, /digest mismatch/);
});
