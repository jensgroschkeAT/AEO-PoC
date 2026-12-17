// AEO orchestrator steps. Each step runs in its own job on a fresh runner.
// Trusted steps (authorize, gate, publish, verdict, finalize, bootstrap,
// recover, correct, unlock) write the central ledger. Agent steps (develop, review) read it,
// never write it, and hand over one plain file plus job outputs.
//
// usage: node tools/aeo/run.mjs <step> [develop|review]

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, lstatSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, GitRefStore, emptyState, RefusedError } from "./ledger.mjs";
import { validatePatch, sha256 } from "./validate-patch.mjs";
import { orderDigest, orderKey, parseVerdict, automergeDecision, TRIGGER } from "./orchestrator.mjs";
import { costMicro, costProblem, countSurchargeMicro, runnerBoundMicro } from "./pricing.mjs";
import { readUntrustedFile } from "./intake.mjs";
import { runAgent, MODEL, MAX_MICRO, NOTHING_SENT, COUNT_SENT, STOPPED } from "./agent.mjs";
import * as publisher from "./publisher.mjs";
import { fetchOldRunLogs, findProof, loadOldRunLogs, RetrievalError } from "./old-run.mjs";

const env = process.env;
const [step, kindArg] = process.argv.slice(2);
const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MODE = env.AEO_MODE === "real" ? "real" : "mock";
const WORK = resolve(env.AEO_WORK ?? join(env.RUNNER_TEMP ?? ".", "aeo-work"));
const REAL_POLICIES = ["docs-poc"]; // the only policy released for real runs
// A real order gets the initial attempt and at most this many reworks. The workflow has room for
// three; the first real acceptance is deliberately smaller. Raising it is a code change and with it
// a new reviewed commit (AEO_APPROVED_SHA) - never a setting.
export const REAL_MAX_REWORK = 1;
const STOP_REF = "refs/heads/aeo-stop"; // live stop signal: this branch exists = stop
const JOBS_PER_RUN = 22, JOB_TIMEOUT_MIN = 10;
const IN_REF = "refs/aeo/in", OUT_REF = "refs/aeo/out"; // transfer refs inside the state directory of one job

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }).trim();
const out = (k, v) => { const f = env.AEO_OUT ?? env.GITHUB_OUTPUT; if (f) appendFileSync(f, `${k}=${String(v ?? "").replace(/[\r\n]/g, " ")}\n`); };
const say = (t) => console.log(`AEO: ${t}`);
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s ?? ""), "base64").toString("utf8")); } catch { return null; } };
const on = () => env.AEO_ENABLED === "true";
const allowed = () => (env.AEO_ALLOWED_STARTERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
function exit(code, msg) { if (msg) (code ? console.error : console.log)(`AEO: ${msg}`); process.exit(code); }

/** Checks that hold for every step of every run. */
function preflight() {
  const event = env.GITHUB_EVENT_NAME;
  if (MODE === "real") {
    if (event !== TRIGGER) exit(1, `real mode needs ${TRIGGER}, not ${event}`);
    // A dispatch can be started on any ref. Real runs are bound to the default branch and to the one commit released by QA.
    if (!env.AEO_DEFAULT_BRANCH || env.GITHUB_REF !== `refs/heads/${env.AEO_DEFAULT_BRANCH}`) exit(1, "real mode runs only on the default branch");
    if (!/^[0-9a-f]{40}$/.test(env.AEO_APPROVED_SHA ?? "") || env.AEO_APPROVED_SHA !== env.GITHUB_SHA) exit(1, "this commit is not the released one (variable AEO_APPROVED_SHA)");
  }
  if (![TRIGGER, "pull_request"].includes(event)) exit(1, `trigger ${event} not allowed`);
  const list = allowed();
  for (const who of [env.GITHUB_ACTOR, env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR]) {
    if (!who || !list.includes(who)) exit(1, `'${who}' is not an authorised starter`);
  }
}

const remote = () => env.AEO_STATE_REMOTE || exit(1, "state remote not configured");
function objects() {
  const dir = resolve(env.AEO_LEDGER_DIR ?? join(WORK, "ledger-objects"));
  if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); git(dir, ["init", "-q", "--bare"]); }
  return dir;
}
function store({ bootstrap = false } = {}) {
  const expectGenesis = env.AEO_LEDGER_GENESIS || null;
  if (MODE === "real" && !bootstrap && !expectGenesis) exit(1, "real mode needs the recorded ledger genesis (variable AEO_LEDGER_GENESIS)");
  if (!/^[A-Za-z0-9._/-]+$/.test(env.AEO_LEDGER_BRANCH ?? "")) exit(1, "ledger branch not configured");
  return new GitRefStore(objects(), {
    remote: remote(), ref: `refs/heads/${env.AEO_LEDGER_BRANCH}`, bootstrap,
    initial: bootstrap ? emptyState() : null, expectGenesis, notBefore: env.AEO_LEDGER_TIP || null,
  });
}
/** Live stop signal: the branch aeo-stop exists. Any failure to check counts as stop. */
function stopRequested() {
  try { return git(objects(), ["ls-remote", remote(), STOP_REF]) !== ""; } catch { return true; }
}
const halted = () => !on() || stopRequested();

function loadManifest(id) {
  if (!/^[a-z0-9-]{1,40}$/.test(id ?? "")) exit(1, "invalid order id");
  const m = JSON.parse(readFileSync(join(ROOT, "tools/aeo/orders", `${id}.json`), "utf8"));
  if (m.id !== id || !/^[a-z0-9-]{1,40}$/.test(m.policy ?? "")) exit(1, "manifest does not match its file name or has no policy");
  if (MODE === "real" && !REAL_POLICIES.includes(m.policy)) exit(1, `policy ${m.policy} is not released for real runs`);
  const policy = JSON.parse(readFileSync(join(ROOT, "tools/aeo/policies", `${m.policy}.json`), "utf8"));
  const expect = m.expect ?? null;
  if (MODE === "real" && !(Array.isArray(expect?.files) && expect.files.length > 0)) exit(1, "a real order must name its exact target files");
  const order = { id: m.id, title: m.title, body: m.body, acceptance: m.acceptance ?? [], expect, baseSha: env.GITHUB_SHA };
  return { order, policy: { ...policy, expect } };
}

/** Context of a trusted step: re-derives everything and compares it with the ledger. */
function context() {
  preflight();
  const { order, policy } = loadManifest(env.AEO_ORDER);
  const st = store();
  const ledger = new Ledger(st);
  const entry = ledger.snapshot().orders[order.id];
  const fence = Number(env.AEO_FENCE);
  const fail = (reason) => {
    try { ledger.setStatus(order.id, "aeo:failed", { reason }, fence); } catch (e) { say(`could not record failure: ${e.message}`); }
    out("next", "FAILED"); exit(1, `aeo:failed: ${reason}`);
  };
  const stop = (before) => {
    try { ledger.setStatus(order.id, "aeo:stopped", { reason: `stopped before ${before}` }, fence); } catch (e) { say(e.message); }
    out("next", "STOPPED"); exit(1, `aeo:stopped: before ${before}`);
  };
  if (!entry) exit(1, "order is not open in the ledger");
  if (entry.attempt !== fence) exit(1, "fenced: this run is no longer the current attempt");
  if (entry.key !== env.AEO_KEY || entry.key !== orderKey(order, policy, entry.run?.approval)) exit(1, "order content or approval changed since authorisation");
  if (entry.run?.codeSha !== env.GITHUB_SHA || entry.run?.runId !== (env.GITHUB_RUN_ID ?? "")) exit(1, "stale run: commit or run does not match the authorisation");
  if (!["running", "aeo:in-review"].includes(entry.status)) exit(1, `order is ${entry.status}`);
  return { order, policy, ledger, st, entry, fence, fail, stop };
}
const tip = (st) => { out("tip", st.tip ?? ""); };
/** Where the job logs of an ended run are kept between the two steps of a correction (same job, same runner). */
const oldRunDir = () => resolve(env.AEO_OLD_RUN_LOGS || join(env.RUNNER_TEMP ?? WORK, "aeo-old-run-logs"));

// ---- mock models: they answer like a model would, as text ---------------------
const SCENARIO = env.AEO_SCENARIO ?? "approve";
const TARGET = "docs/aeo/poc/GLOSSARY.md";
const TERMS = ["Order: one approved piece of work with a fixed base commit.", "Policy: the paths an order may change.", "Ledger: the central record of cycles and spend.", "Verdict: the reviewer's structured result for one commit.", "Kill switch: the setting that stops every run before its next step."];
const glossary = (n, extra = []) => ["# Glossary", "", ...TERMS.slice(0, n).map((t) => `- ${t}`), ...extra];
const wholeFile = (path, before, after) => (before === null
  ? `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${after.length} @@\n${after.map((l) => `+${l}`).join("\n")}\n`
  : `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${before.length} +1,${after.length} @@\n${before.map((l) => `-${l}`).join("\n")}\n${after.map((l) => `+${l}`).join("\n")}\n`);
function headFile(headSha, path) {
  if (!headSha) return null;
  const dir = objects();
  git(dir, ["fetch", "-q", remote(), headSha]);
  try { return git(dir, ["show", `${headSha}:${path}`]).split("\n"); } catch { return null; }
}
async function mockModel({ kind, cycle, headSha }) {
  if (kind === "develop") {
    const before = cycle === 0 ? null : headFile(headSha, TARGET);
    const short = ["rework", "lenient-reviewer"].includes(SCENARIO) && cycle === 0;
    const after = SCENARIO === "rework-limit" ? glossary(5, Array.from({ length: cycle }, (_, i) => `<!-- rework ${i + 1} -->`)) : glossary(short ? 4 : 5);
    let text = wholeFile(TARGET, before, after);
    if (SCENARIO === "bad-path") text = wholeFile(".github/workflows/x.yml", null, ["on: push"]);
    if (SCENARIO === "extra-file") text += wholeFile("docs/aeo/poc/NOTE-1.md", null, ["# Note"]);
    // The first real run's developer answer: a correct patch whose last line has no line feed.
    if (SCENARIO === "no-final-lf") text = text.replace(/\n$/, "");
    // No digest from the mock (except to simulate tampering): the agent step computes it over what it stores.
    return { text, usage: { input_tokens: 500000, output_tokens: SCENARIO === "overrun" ? 600000 : 56000 }, ...(SCENARIO === "tamper" ? { digest: sha256("other") } : {}) };
  }
  const v = SCENARIO === "reject" ? "REJECT" : SCENARIO === "rework-limit" ? "REWORK" : SCENARIO === "rework" && cycle === 0 ? "REWORK" : "APPROVE";
  const text = SCENARIO === "bad-verdict" ? "LGTM, please merge to main" : JSON.stringify({ verdict: v, reviewedSha: headSha, findings: v === "REWORK" ? ["a term is missing"] : [] });
  return { text, usage: { input_tokens: 200000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40000, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 240000 } };
}

/** Deterministic check of the order's machine-readable expectations on the whole change against the base. */
function acceptance(expect, cumulative, read) {
  if (!expect) return [];
  const problems = [];
  const changed = cumulative.map((f) => f.path).sort();
  if (cumulative.some((f) => f.status === "D")) problems.push("a file was deleted");
  if (JSON.stringify(changed) !== JSON.stringify([...expect.files].sort())) problems.push(`changed files are ${changed.join(", ") || "none"}; the order allows exactly ${expect.files.join(", ")}`);
  for (const [path, needles] of Object.entries(expect.mustContain ?? {})) {
    const text = (read(path) ?? "").toLowerCase();
    for (const n of needles) if (!text.includes(String(n).toLowerCase())) problems.push(`${path} does not mention '${n}'`);
  }
  return problems;
}

/**
 * Settles the reservation of the agent step that ran before this trusted step. Three outcomes are
 * kept apart, in the ledger as well:
 *   nothing sent                    reservation released, nothing booked
 *   count sent or possibly sent     reservation released, the count booked as if billed - never free;
 *                                   without a usable size for it, the whole reservation is booked
 *   model request (possibly) sent   real cost from trusted usage, otherwise the whole reservation and a lock
 */
function settle(c, kind) {
  const rid = env.AEO_RID;
  const nosend = env.AEO_NOSEND;
  if (env.AEO_SENT === "false" && NOTHING_SENT.includes(nosend)) {
    c.ledger.abort(rid, { requestSent: false, outcome: "nothing-sent" });
    return STOPPED.includes(nosend) ? c.stop(`${kind} request`) : c.fail(`${kind} request was not sent (${nosend}): ${env.AEO_ERROR ?? ""}`);
  }
  const counted = /^[0-9]{1,9}$/.test(env.AEO_COUNTED ?? "") ? Number(env.AEO_COUNTED) : null;
  const surcharge = counted === null ? null : countSurchargeMicro(MODEL[kind], counted);
  if (env.AEO_SENT === "false" && COUNT_SENT.includes(nosend)) {
    const sure = nosend !== "count"; // a failed count may or may not have reached the provider
    if (surcharge === null || surcharge > MAX_MICRO[kind]) {
      // No usable size for the count: nothing proves a smaller amount, so the reservation is booked in full.
      c.ledger.abort(rid, { requestSent: true, outcome: "count-unknown-size" });
      return c.fail(`${kind}: token count without a usable size, full reservation charged`);
    }
    // Book first, release second: if this step dies in between, the reservation is still held and a
    // recovery books it in full. The other order could release it and lose the count.
    c.ledger.charge(surcharge, `token count ${sure ? "sent" : "possibly sent"}, no model request (${nosend}) for ${rid}`);
    c.ledger.abort(rid, { requestSent: false, outcome: sure ? "count-sent" : "count-possibly-sent" });
    return STOPPED.includes(nosend) ? c.stop(`${kind} request`) : c.fail(`${kind} model request was not sent (${nosend}): ${env.AEO_ERROR ?? ""}`);
  }
  // Anything else, including missing or contradictory outputs, is treated as sent.
  if (env.AEO_SENT !== "true") { c.ledger.abort(rid, { requestSent: true, outcome: "model-request-possibly-sent" }); return c.fail(`${kind}: outputs missing or invalid, full reservation charged`); }
  const usage = unb64(env.AEO_USAGE);
  const cost = usage === null ? null : costMicro(MODEL[kind], usage);
  // A real model request always comes with its count; the mock models have none.
  const countPart = counted === null && MODE !== "real" && (env.AEO_COUNTED ?? "") === "" ? 0 : surcharge;
  const sum = cost === null || countPart === null ? null : cost + countPart;
  const settled = c.ledger.settle(rid, Number.isSafeInteger(sum) ? sum : null, { outcome: "model-request-sent" });
  say(`${kind} settled: ${settled.actualMicro} micro-USD (${settled.state})`);
  // Why a usage was not priced is said here, so that the cause is visible without decoding anything.
  if (sum === null) say(`${kind} usage not priced: ${usage === null ? "usage not readable" : costProblem(MODEL[kind], usage) ?? "token count not usable"}`);
  if (settled.locked) c.fail(`budget locked after ${kind}`);
  if (env.AEO_OK !== "true") c.fail(`${kind}: ${env.AEO_ERROR ?? "no usable answer"}`);
}

const steps = {
  /** One-time creation of the real ledger. Refused once a genesis has ever been recorded. */
  bootstrap() {
    preflight();
    if (env.GITHUB_EVENT_NAME !== TRIGGER) exit(1, "bootstrap needs an explicit dispatch");
    if (env.AEO_LEDGER_GENESIS_RECORDED) exit(1, "a ledger was already created for this repository (variable AEO_LEDGER_GENESIS is set); it is never created again");
    const st = store({ bootstrap: true });
    if (st.currentTip()) exit(1, "ledger already exists; it is never re-created");
    const ledger = new Ledger(st);
    ledger.update((s) => { s.charges.push({ micro: 0, reason: `bootstrap by ${env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR}` }); });
    const s = ledger.snapshot();
    out("genesis", s.genesis);
    say(`ledger created. Record this value as repository variable AEO_LEDGER_GENESIS: ${s.genesis}`);
  },

  /** Free check, no model call: are both model ids available to the configured keys? */
  async models() {
    preflight();
    const a = await import("./adapters/anthropic.mjs"), o = await import("./adapters/openai.mjs");
    const results = {};
    for (const [name, mod, key, model] of [["develop", a, env.ANTHROPIC_API_KEY, MODEL.develop], ["review", o, env.OPENAI_API_KEY, MODEL.review]]) {
      try { results[name] = (await mod.modelAvailable({ apiKey: key, model, timeoutMs: 20_000 })) ? "available" : "not available"; }
      catch (e) { results[name] = `not verified: ${e.message}`; }
      say(`${model}: ${results[name]}`);
    }
    out("models_ok", Object.values(results).every((r) => r === "available"));
    if (!Object.values(results).every((r) => r === "available")) exit(1, "model availability not proven");
  },

  /** Authorised recovery of an order whose run ended without settling. Ledger only; no model is called. */
  recover() {
    preflight();
    if (env.GITHUB_EVENT_NAME !== TRIGGER) exit(1, "recovery needs an explicit dispatch");
    const ledger = new Ledger(store());
    const entry = ledger.snapshot().orders[env.AEO_ORDER];
    if (!entry || !["running", "aeo:in-review"].includes(entry.status)) exit(1, "nothing to recover");
    if (!entry.run?.runId || entry.run.runId !== env.AEO_OLD_RUN_ID || env.AEO_OLD_RUN_STATUS !== "completed") exit(1, "the old run is not proven to have ended");
    const r = ledger.recoverOrder(env.AEO_ORDER, `recovered by ${env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR}`);
    say(`recovered: ${r.charged} held reservation(s) charged in full; the old run is fenced`);
  },

  /**
   * Fetches the job logs of an ended run for the correction that follows. Reads only; writes the
   * logs unchanged into this job's own temporary directory. No ledger access, no model.
   * A log that cannot be fetched ends this step with the reason - it is never "not found".
   */
  async "old-run-logs"() {
    preflight();
    if (env.GITHUB_EVENT_NAME !== TRIGGER) exit(1, "reading an old run needs an explicit dispatch");
    const dir = oldRunDir();
    let manifest;
    try { manifest = await fetchOldRunLogs({ repo: env.GITHUB_REPOSITORY, runId: env.AEO_OLD_RUN_ID ?? "", token: env.AEO_READ_TOKEN, dir }); }
    catch (e) { if (e instanceof RetrievalError) exit(1, `could not fetch the logs of run ${String(env.AEO_OLD_RUN_ID ?? "").slice(0, 20)}: ${e.message}`); throw e; }
    say(`run ${manifest.runId}: status ${manifest.status}, conclusion ${manifest.conclusion}; ${manifest.jobs.length} job log(s) fetched`);
    for (const j of manifest.jobs) say(`  job ${j.id} (${j.name}): ${j.bytes} bytes, sha256 ${j.sha256}`);
  },

  /**
   * Authorised correction of one booking that was made at the maximum because the usage could not be
   * priced at the time. Ledger only; no model is called and nothing is unlocked.
   * The usage is the one the ended run reported (its `AEO_USAGE` job output). It must stand in one
   * of that run's own job logs, fetched by the step before this one, together with the reservation
   * and the count; it is priced with the code of this commit. Without `confirm` nothing is
   * written: the step prints the amount it would book. With `confirm` equal to that amount, it
   * appends the correction.
   */
  correct() {
    preflight();
    if (env.GITHUB_EVENT_NAME !== TRIGGER) exit(1, "a correction needs an explicit dispatch");
    if (MODE !== "real") exit(1, "a correction is for the real ledger only");
    const rid = env.AEO_RID ?? "";
    const ledger = new Ledger(store());
    const s = ledger.snapshot();
    const r = s.reservations[rid];
    if (!r) exit(1, "unknown reservation");
    if (r.orderId !== env.AEO_ORDER || !MODEL[r.meta?.kind]) exit(1, "reservation does not belong to this order");
    const model = MODEL[r.meta.kind];
    const raw = String(env.AEO_USAGE ?? "");
    const usage = /^[A-Za-z0-9+/=]{1,4000}$/.test(raw) ? unb64(raw) : null;
    const counted = /^[0-9]{1,9}$/.test(env.AEO_COUNTED ?? "") ? Number(env.AEO_COUNTED) : null;
    if (usage === null || counted === null) exit(1, "the usage and the count of the ended run are needed, as that run reported them");
    // Where the figures come from: the logs of the run this reservation was made in, and nothing else.
    let old;
    try { old = loadOldRunLogs(oldRunDir()); }
    catch (e) { if (e instanceof RetrievalError) exit(1, `no evidence: ${e.message}`); throw e; }
    if (!r.meta?.runId || old.manifest.runId !== r.meta.runId || old.manifest.runId !== env.AEO_OLD_RUN_ID) exit(1, "the fetched logs are not those of the run this reservation was made in");
    if (old.manifest.repo !== env.GITHUB_REPOSITORY) exit(1, "the fetched logs are from another repository");
    if (old.manifest.status !== "completed") exit(1, "the run of this reservation is not proven to have ended");
    const { proof, seen } = findProof(old.logs, { rid, usage: raw, counted: String(counted) });
    if (!proof) {
      for (const line of seen) say(line);
      exit(1, `the logs of the ended run were fetched (${old.logs.length} job log(s)), but none shows this usage and this count for this reservation`);
    }
    say(`evidence: job ${proof.jobId} of run ${old.manifest.runId} reports this reservation, usage and count (log sha256 ${proof.logSha256})`);
    const cost = costMicro(model, usage), surcharge = countSurchargeMicro(model, counted);
    if (cost === null || surcharge === null) exit(1, `this usage is not priced: ${costProblem(model, usage) ?? "count not usable"}`);
    const corrected = cost + surcharge;
    say(`reservation ${rid}: booked ${r.actualMicro} micro-USD (${r.state}); priced now: ${cost} model request + ${surcharge} token count = ${corrected} micro-USD`);
    if ((env.AEO_CONFIRM ?? "") === "") return say(`nothing written. To book the correction, start again with confirm=${corrected}`);
    if (env.AEO_CONFIRM !== String(corrected)) exit(1, "confirm does not match the amount priced from this usage");
    const by = env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR;
    let res;
    try { res = ledger.correctUnknownCost(rid, corrected, { by, evidence: `run ${r.meta.runId} job ${proof.jobId} log sha256 ${proof.logSha256}; usage sha256 ${sha256(raw)}; count ${counted}; priced by ${String(env.GITHUB_SHA).slice(0, 12)}` }); }
    catch (e) { if (e instanceof RefusedError) exit(1, `refused: ${e.message}`); throw e; }
    say(`corrected: ${res.deltaMicro} micro-USD; spent is now ${res.spentMicro} micro-USD; budget locked: ${res.locked}`);
  },

  /**
   * Authorised lifting of a budget lock. Ledger only; no model is called. Without `confirm` nothing
   * is written: the step prints the state. With `confirm` equal to the spent amount shown and a
   * note that says why, it appends the unlock.
   */
  unlock() {
    preflight();
    if (env.GITHUB_EVENT_NAME !== TRIGGER) exit(1, "unlocking needs an explicit dispatch");
    if (MODE !== "real") exit(1, "unlocking is for the real ledger only");
    const ledger = new Ledger(store());
    const s = ledger.snapshot();
    if (!s.budget.locked) exit(1, "the budget is not locked");
    const open = Object.entries(s.reservations).filter(([id, r]) => r.state === "settled-unknown-cost" && !(s.corrections ?? []).some((c) => c.reservationId === id)).map(([id]) => id);
    say(`locked: ${s.budget.lockReason}; spent ${s.budget.spentMicro} micro-USD, reserved ${s.budget.reservedMicro}; bookings at the maximum without a correction: ${open.length ? open.join(", ") : "none"}`);
    if ((env.AEO_CONFIRM ?? "") === "") return say(`nothing written. To unlock, start again with confirm=${s.budget.spentMicro} and a note`);
    if (env.AEO_CONFIRM !== String(s.budget.spentMicro)) exit(1, "confirm does not match the spent amount");
    const note = String(env.AEO_NOTE ?? "").trim();
    if (note.length < 20) exit(1, "a note of at least 20 characters is needed: what was checked, and against what");
    try { ledger.unlockBudget(env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR, note); }
    catch (e) { if (e instanceof RefusedError) exit(1, `refused: ${e.message}`); throw e; }
    say("unlocked; the lock, its reason and this act stay in the ledger");
  },

  authorize() {
    preflight();
    if (env.GITHUB_RUN_ATTEMPT !== "1") { out("next", "REFUSED"); exit(1, "re-runs are not allowed; start a new run"); }
    if (halted()) { out("next", "STOPPED"); exit(1, "aeo:stopped: before start"); }
    const { order, policy } = loadManifest(env.AEO_ORDER);
    const approval = { by: env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR, orderDigest: orderDigest(order, policy), revision: env.GITHUB_SHA };
    const key = orderKey(order, policy, approval);
    const st = store({ bootstrap: MODE === "mock" && env.AEO_MOCK_BOOTSTRAP === "true" });
    const ledger = new Ledger(st);
    let opened;
    try { opened = ledger.openOrder(order.id, key, MODE === "real" ? { maxCycles: REAL_MAX_REWORK } : {}); } catch (e) { if (e instanceof RefusedError) { out("next", "REFUSED"); exit(1, `refused: ${e.message}`); } throw e; }
    if (opened.resumed) { out("next", "NOOP"); return say(`order already ${opened.order.status}; nothing to do`); }
    const fence = opened.order.attempt;
    ledger.setStatus(order.id, "running", { headSha: null, cumulative: [], findings: [], run: { approval, codeSha: env.GITHUB_SHA, policy: policy.name, mode: MODE, runId: env.GITHUB_RUN_ID ?? "" } }, fence);
    // Runner minutes of the whole run, every job at its timeout, booked before anything else.
    const runner = runnerBoundMicro({ jobs: JOBS_PER_RUN, timeoutMinutes: JOB_TIMEOUT_MIN, billed: env.AEO_RUNNER_BILLED !== "false" });
    if (runner > 0 && ledger.charge(runner, `runner bound for run ${env.GITHUB_RUN_ID ?? ""}`).locked) {
      ledger.setStatus(order.id, "aeo:failed", { reason: "budget does not cover the runner bound" }, fence); out("next", "FAILED"); exit(1, "budget does not cover the runner bound");
    }
    out("key", key); out("fence", fence); out("genesis", ledger.snapshot().genesis); out("next", "RUN"); tip(st);
    say(`aeo:running: order ${order.id}, key ${key}, code ${String(env.GITHUB_SHA).slice(0, 7)}, mode ${MODE}`);
  },

  /** Reserves the worst case of the next paid call and issues the one-time permission for it. */
  gate() {
    const kind = kindArg;
    if (!MAX_MICRO[kind]) exit(1, "gate needs develop or review");
    const c = context();
    if (env.GITHUB_RUN_ATTEMPT !== "1") c.fail("re-run of a job: not allowed, start a new run");
    if (halted()) c.stop(`${kind} reservation`);
    const cycle = c.entry.cycles;
    const rid = `${c.entry.key}:a${c.fence}:${kind}:${cycle}`;
    let res;
    try { res = c.ledger.reserve(rid, c.order.id, MAX_MICRO[kind], c.fence, { runId: env.GITHUB_RUN_ID ?? "", runAttempt: env.GITHUB_RUN_ATTEMPT, kind, cycle }); }
    catch (e) { if (e instanceof RefusedError) c.fail(e.message); throw e; }
    if (res.warn) say("WARNING: the budget warning threshold is reached");
    out("rid", rid); out("cycle", cycle); out("head_sha", c.entry.headSha ?? ""); out("grant", `${env.GITHUB_RUN_ID ?? ""}:1:${kind}:${cycle}:${rid}`); tip(c.st);
    say(`reserved ${MAX_MICRO[kind]} micro-USD for ${kind}, cycle ${cycle}`);
  },

  async agent() {
    const kind = kindArg;
    if (!MAX_MICRO[kind]) exit(1, "agent needs develop or review");
    preflight();
    const { order, policy } = loadManifest(env.AEO_ORDER);
    const res = await runAgent({
      kind, env, root: ROOT, work: WORK, order, policy, mock: mockModel, stopRequested,
      readLedger: () => new Ledger(store()).snapshot(),
    });
    const { normalized, ...outputs } = res;
    for (const [k, v] of Object.entries(outputs)) out(k, v);
    if (normalized) say(`${kind}: the answer was normalised before it was stored: ${normalized}`);
    say(res.sent === "true" ? `${kind}: request made, answer ${res.ok === "true" ? "stored" : "not usable"}` : `${kind}: no request (${res.nosend}): ${res.error}`);
  },

  publish() {
    const c = context();
    settle(c, "develop");
    let patch;
    try { patch = readUntrustedFile(resolve(env.AEO_IN), "change.patch", { maxBytes: c.policy.maxBytes ?? 200_000 }); } catch (e) { c.fail(`artefact: ${e.message}`); }
    const check = validatePatch(patch, c.policy);
    if (check.digest !== env.AEO_DIGEST) c.fail("artefact digest mismatch");
    if (!check.ok) c.fail(`patch rejected: ${check.violations.join("; ")}`);
    if (halted()) c.stop("publish");
    const scratch = join(WORK, "scratch");
    const cycle = c.entry.cycles;
    const branch = publisher.branchFor(c.entry.key);
    let pub, problems, step = "prepare the working copy";
    try {
      git(ROOT, ["worktree", "add", "-q", "--detach", scratch, c.order.baseSha]);
      // Only the state directory of this job can reach the remote (its access lives in that directory's
      // configuration). The checkout and the scratch tree carry no access, so every remote call goes
      // through it and commits move between the two locally.
      const obj = objects();
      step = "read the agent branch";
      const remoteHead = (git(obj, ["ls-remote", remote(), `refs/heads/${branch}`]).split(/\s+/)[0]) || null;
      if (cycle === 0 ? remoteHead : remoteHead !== c.entry.headSha) throw new Error("agent branch is not at the last reviewed commit");
      if (remoteHead) {
        step = "fetch the agent branch";
        git(obj, ["fetch", "-q", "--update-shallow", ROOT, `+HEAD:${IN_REF}-base`]); // so that only the commits above the base are transferred
        git(obj, ["fetch", "-q", remote(), `+refs/heads/${branch}:${IN_REF}`]);
        if (git(obj, ["rev-parse", IN_REF]) !== remoteHead) throw new Error("agent branch moved while it was fetched");
        git(scratch, ["fetch", "-q", "--update-shallow", obj, `${IN_REF}:refs/heads/${branch}`]);
      }
      step = "apply the patch";
      pub = publisher.publish({ workdir: scratch, baseSha: c.order.baseSha, key: c.entry.key, cycle, patch, files: check.files, expectHead: cycle === 0 ? null : c.entry.headSha });
      if (JSON.stringify(pub.changedFiles) !== JSON.stringify(check.files)) throw new Error("published files differ from validated files");
      for (const f of pub.cumulative) {
        if (!c.policy.allow.some((a) => (a.endsWith("/**") ? f.path.startsWith(a.slice(0, -2)) : f.path === a))) throw new Error(`cumulative change leaves the policy: ${f.path}`);
        if (f.status !== "D" && lstatSync(join(scratch, f.path)).isSymbolicLink()) throw new Error(`symlink in result: ${f.path}`);
      }
      // Static checks only. Nothing from the patch is executed.
      for (const f of pub.cumulative.filter((x) => x.status !== "D")) if (!f.path.endsWith(".md") || readFileSync(join(scratch, f.path), "utf8").trim() === "") throw new Error(`static check failed for ${f.path}`);
      problems = acceptance(c.policy.expect, pub.cumulative, (p) => (existsSync(join(scratch, p)) ? readFileSync(join(scratch, p), "utf8") : null));
      if (problems.some((p) => p.startsWith("changed files are") || p === "a file was deleted")) throw new Error(problems[0]);
      // Hand over exactly the validated commit to the state directory and push it from there.
      step = "hand over the validated commit";
      git(obj, ["fetch", "-q", "--update-shallow", ROOT, `+refs/heads/${branch}:${OUT_REF}`]);
      if (git(obj, ["rev-parse", OUT_REF]) !== pub.headSha) throw new Error("handed-over commit is not the validated one");
      step = "push the agent branch";
      git(obj, ["push", "-q", remote(), `${pub.headSha}:refs/heads/${branch}`]); // plain push, never forced
    } catch (e) { c.fail(`publish (${step}): ${publisher.gitDiagnostic(e)}`); }
    c.ledger.setStatus(c.order.id, "aeo:in-review", { headSha: pub.headSha, cumulative: pub.cumulative, branch, acceptance: problems }, c.fence);
    out("head_sha", pub.headSha); out("branch", branch); tip(c.st);
    say(`aeo:in-review: ${pub.headSha.slice(0, 7)} on ${branch}; deterministic acceptance: ${problems.length ? problems.join("; ") : "passed"}`);
  },

  verdict() {
    const c = context();
    settle(c, "review");
    let raw;
    try { raw = readUntrustedFile(resolve(env.AEO_IN), "verdict.json", { maxBytes: 20_000 }); } catch (e) { c.fail(`artefact: ${e.message}`); }
    if (sha256(raw) !== env.AEO_DIGEST) c.fail("artefact digest mismatch");
    const v = parseVerdict(raw, c.entry.headSha);
    if (!v.ok) c.fail(`review: ${v.reason}`);
    if (halted()) c.stop("verdict publication");
    // The reviewer cannot approve what the deterministic check of the order rejects.
    const open = c.entry.acceptance ?? [];
    const verdict = v.verdict === "APPROVE" && open.length ? "REWORK" : v.verdict;
    const findings = verdict === "REWORK" ? [...v.findings, ...open].slice(0, 20) : v.findings;
    mkdirSync(WORK, { recursive: true });
    writeFileSync(join(WORK, "verdict-published.md"), `AEO verdict for ${c.entry.headSha}: ${verdict}\n${findings.map((f) => `- ${f}`).join("\n")}\n`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**Verdict** for \`${c.entry.headSha.slice(0, 7)}\`: ${verdict}${verdict !== v.verdict ? ` (reviewer said ${v.verdict}; deterministic acceptance failed)` : ""}\n`);
    if (verdict === "APPROVE") {
      if (halted()) c.stop("merge decision");
      const baseNow = MODE === "real" ? git(objects(), ["ls-remote", remote(), `refs/heads/${env.AEO_DEFAULT_BRANCH}`]).split(/\s+/)[0] : c.order.baseSha;
      const merge = automergeDecision({
        killSwitchOn: on(), qualifiedScope: c.policy.automerge === true, verdict, headSha: c.entry.headSha, reviewedSha: c.entry.headSha,
        ciGreen: true, pathsWithinPolicy: true, baseMoved: baseNow !== c.order.baseSha, mainProtected: false, publishEffectUnknown: true,
      });
      c.ledger.setStatus(c.order.id, "aeo:approved", { merge, reviewedSha: c.entry.headSha }, c.fence);
      out("next", "APPROVED"); tip(c.st);
      return say(`aeo:approved at ${c.entry.headSha.slice(0, 7)}; automerge ${merge.wouldMerge ? "would proceed (simulated)" : `declined: ${merge.reasons.join("; ")}`}`);
    }
    if (verdict === "REWORK") {
      try {
        c.ledger.nextCycle(c.order.id, c.fence);
        c.ledger.setStatus(c.order.id, "running", { findings, reviewedSha: c.entry.headSha }, c.fence);
        out("next", "REWORK"); tip(c.st);
        return say("rework requested");
      } catch (e) { if (!(e instanceof RefusedError)) throw e; }
    }
    c.ledger.setStatus(c.order.id, "aeo:escalated", { reason: verdict === "REJECT" ? "rejected by reviewer" : "rework limit reached", reviewedSha: c.entry.headSha }, c.fence);
    out("next", "ESCALATED"); tip(c.st);
    say("aeo:escalated: decision is with the product owner");
  },

  finalize() {
    const s = new Ledger(store()).snapshot();
    const o = s.orders[env.AEO_ORDER] ?? {};
    const usd = (m) => (m / 1e6).toFixed(6);
    const text = [`### AEO run (${MODE})`, "", "| | |", "|---|---|", `| Order | \`${env.AEO_ORDER}\` |`, `| Final state | \`${o.status ?? "unknown"}\`${o.reason ? ` – ${o.reason}` : ""} |`,
      `| Cycles | ${o.cycles ?? 0} |`, `| Reviewed commit | \`${o.reviewedSha ?? o.headSha ?? "-"}\` on \`${o.branch ?? "-"}\` |`,
      `| Spent / reserved / locked | ${usd(s.budget.spentMicro)} / ${usd(s.budget.reservedMicro)} USD / ${s.budget.locked} |`,
      ...((s.corrections ?? []).length ? [`| Corrections | ${s.corrections.length} (${usd(s.corrections.reduce((a, c) => a + c.deltaMicro, 0))} USD) |`] : []),
      `| Warning threshold | ${s.budget.spentMicro + s.budget.reservedMicro >= s.limits.warnMicro ? "**reached**" : "not reached"} |`,
      `| Ledger version | ${s.version} |`, ""].join("\n");
    console.log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    out("state", o.status ?? "unknown");
  },

  /**
   * Pull-request mock only: the state repository travels between jobs as a git bundle plus the list of
   * shallow boundary commits (the runner's checkout is shallow, so the agent branch has a cut-off history).
   */
  "state-out"() {
    const dir = join(WORK, "state");
    mkdirSync(dir, { recursive: true });
    git(remote(), ["bundle", "create", "-q", join(dir, "state.bundle"), "--all"]);
    const shallow = join(remote(), "shallow");
    writeFileSync(join(dir, "state.shallow"), existsSync(shallow) ? readFileSync(shallow, "utf8") : "");
    say("state bundled");
  },
  "state-in"() {
    const dir = resolve(env.AEO_IN);
    const names = readdirSync(dir).sort();
    if (JSON.stringify(names) !== JSON.stringify(["state.bundle", "state.shallow"])) exit(1, "unexpected files in the state artefact");
    for (const [n, max] of [["state.bundle", 30_000_000], ["state.shallow", 5_000]]) {
      const st = lstatSync(join(dir, n));
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > max) exit(1, `${n} is not a regular file of acceptable size`);
    }
    const shallow = readFileSync(join(dir, "state.shallow"), "utf8").split("\n").filter(Boolean);
    if (shallow.some((l) => !/^[0-9a-f]{40}$/.test(l))) exit(1, "state.shallow is not a list of commit ids");
    const target = remote();
    mkdirSync(target, { recursive: true });
    git(target, ["init", "-q", "--bare"]);
    git(target, ["config", "receive.shallowUpdate", "true"]);
    if (shallow.length) writeFileSync(join(target, "shallow"), shallow.join("\n") + "\n");
    git(target, ["bundle", "verify", "-q", join(dir, "state.bundle")]);
    git(target, ["fetch", "-q", join(dir, "state.bundle"), "refs/heads/*:refs/heads/*"]); // git objects only; no file tree is unpacked
    say("state restored");
  },
};

if (!steps[step]) exit(1, `unknown step '${step}'`);
await steps[step]();
