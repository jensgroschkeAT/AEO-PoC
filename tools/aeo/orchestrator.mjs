// AEO orchestrator core (dry-run capable). One order, one explicit start, at
// most three rework cycles, no merge. Agents are injected, so the same code
// runs with simulated agents (AEO-02) and, after separate approval, real ones.
//
// Trust boundary: everything an agent returns (patch, verdict, text) is data.
// It is validated, hashed and passed on as a file. It is never executed,
// evaluated or interpolated into a command.

import { validatePatch, sha256 } from "./validate-patch.mjs";
import { RefusedError } from "./ledger.mjs";
import { costMicro } from "./pricing.mjs";

export const VERDICTS = ["APPROVE", "REWORK", "REJECT"];
export const TRIGGER = "workflow_dispatch";

const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v ?? null);

/**
 * Digest over everything that defines the work: id, base commit, title, body,
 * acceptance criteria and the full policy. Any change yields a new digest, so
 * an approval or a finished run can never be replayed for different content.
 */
export function orderDigest(order, policy) {
  return sha256(canonical({
    id: order.id, baseSha: order.baseSha, title: order.title, body: order.body,
    acceptance: order.acceptance ?? [], policy,
  }));
}

/** Idempotency key: content digest plus the revision of the approval that released it. */
export function orderKey(order, policy, approval) {
  return sha256(`${orderDigest(order, policy)}|${approval?.revision ?? ""}`).slice(0, 16);
}

/** Strict check of the reviewer output; anything else counts as a failure. */
export function parseVerdict(raw, reviewedSha) {
  let v = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return { ok: false, reason: "verdict is not JSON" }; } }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "verdict is not an object" };
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "findings,reviewedSha,verdict") return { ok: false, reason: "verdict has unexpected fields" };
  if (!VERDICTS.includes(v.verdict)) return { ok: false, reason: "unknown verdict value" };
  if (v.reviewedSha !== reviewedSha) return { ok: false, reason: "verdict refers to a different commit" };
  if (!Array.isArray(v.findings) || v.findings.some((f) => typeof f !== "string" || f.length > 500) || v.findings.length > 20) {
    return { ok: false, reason: "findings malformed" };
  }
  return { ok: true, verdict: v.verdict, findings: v.findings };
}

/**
 * Automerge is only ever simulated here. Returns what a merge gate would
 * decide and why; it never merges.
 */
export function automergeDecision(f) {
  const reasons = [];
  if (!f.killSwitchOn) reasons.push("kill switch is off");
  if (!f.qualifiedScope) reasons.push("order type not qualified for automerge");
  if (f.verdict !== "APPROVE") reasons.push("no approval");
  if (!f.headSha || f.headSha !== f.reviewedSha) reasons.push("head differs from reviewed commit");
  if (!f.ciGreen) reasons.push("required checks not green on head");
  if (!f.pathsWithinPolicy) reasons.push("paths outside policy");
  if (f.baseMoved) reasons.push("base branch moved since review");
  if (!f.mainProtected) reasons.push("main is not protected");
  if (f.publishEffectUnknown) reasons.push("effect of a merge on downstream publishing is unknown");
  return { wouldMerge: reasons.length === 0, reasons, simulated: true };
}

/**
 * @param {object} p
 * @param {{id:string,title:string,body:string,acceptance?:string[],baseSha:string}} p.order  untrusted content
 * @param {{actor:string,trigger:string,approval:{by:string,orderDigest:string,revision:string}}} p.trusted
 *        Built by the authorising job from the platform's own event data (who started the run, which
 *        approval record exists). Never taken from the order text, a comment body or a workflow input.
 * @param {object} p.policy
 * @param {{allowedStarters:string[], killSwitch:()=>boolean, maxMicro:{develop:number,review:number},
 *          model:{develop:string,review:string}, timeoutMs?:number, mainProtected?:boolean}} p.config
 * @param {import("./ledger.mjs").Ledger} p.ledger
 * @param {{develop:Function, review:Function}} p.agents  trusted adapters; they return {usage,...} from the provider response
 * @param {{publish:Function, publishVerdict:Function, runChecks:Function, headOf:Function, baseHead:Function}} p.repo
 */
export async function runOrder({ order, trusted, policy, config, ledger, agents, repo }) {
  const trace = [];
  const log = (state, detail = "") => { trace.push(detail ? `${state}: ${detail}` : state); };
  const result = (state, extra = {}) => ({ state, trace, ...extra });
  const on = () => config.killSwitch() === true;

  // 1. Authorisation from trusted data only.
  if (!trusted || trusted.trigger !== TRIGGER) { log("refused", `trigger ${trusted?.trigger}`); return result("refused"); }
  if (!config.allowedStarters.includes(trusted.actor)) { log("refused", "starter not allowed"); return result("refused"); }
  const approval = trusted.approval;
  if (!approval || !config.allowedStarters.includes(approval.by)) { log("refused", "no approval by the product owner"); return result("refused"); }
  if (approval.orderDigest !== orderDigest(order, policy)) { log("refused", "approval does not match the order content"); return result("refused"); }
  if (!on()) { log("aeo:stopped", "kill switch before start"); return result("aeo:stopped"); }

  const key = orderKey(order, policy, approval);
  let opened;
  try { opened = ledger.openOrder(order.id, key); }
  catch (e) { if (e instanceof RefusedError) { log("refused", e.message); return result("refused"); } throw e; }
  if (opened.resumed) { log("noop", `order already ${opened.order.status}`); return result(opened.order.status, { resumed: true }); }
  const attempt = opened.order.attempt;
  log("aeo:running");

  const end = (state, extra = {}) => { ledger.setStatus(order.id, state, extra, attempt); log(state, extra.reason ?? ""); return result(state, extra); };
  const fail = (reason) => end("aeo:failed", { reason });
  const stop = (step) => end("aeo:stopped", { reason: `kill switch before ${step}` });
  const withTimeout = (promise) => {
    if (!config.timeoutMs) return promise;
    let timer;
    const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), config.timeoutMs); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  };

  /** One paid call: reserve, re-check the kill switch, call, settle with the trusted cost. */
  const paid = async (kind, cycle, call) => {
    const rid = `${key}:a${attempt}:${kind}:${cycle}`; // unique per attempt; an id is never reused
    try { ledger.reserve(rid, order.id, config.maxMicro[kind], attempt); }
    catch (e) { if (e instanceof RefusedError) return { refused: e.message }; throw e; }
    if (!on()) { ledger.abort(rid, { requestSent: false }); return { stopped: true }; }
    let out;
    try { out = await withTimeout(call()); }
    catch (e) {
      // Released only when it is certain that nothing at all was sent. A count that was or may have
      // been sent is not free; this in-process core has no size for it and books the reservation.
      const nothingSent = e?.requestSent === false && ["no-key", "input-limit"].includes(e?.nosend);
      ledger.abort(rid, { requestSent: !nothingSent, outcome: nothingSent ? "nothing-sent" : "not-proven-unsent" });
      return { error: e?.message ?? "agent error" };
    }
    const settled = ledger.settle(rid, costMicro(config.model[kind], out?.usage, config.prices));
    if (settled.locked) return { error: `budget locked after ${kind}: ${ledger.snapshot().budget.lockReason}` };
    return { out };
  };

  try {
    let findings = [];
    for (;;) {
      const cycle = ledger.snapshot().orders[order.id].cycles;

      // 2. Develop: read-only agent returns a patch as text.
      const dev = await paid("develop", cycle, () => agents.develop({ order, cycle, findings }));
      if (dev.stopped) return stop("develop");
      if (dev.refused) return fail(dev.refused);
      if (dev.error) return fail(`develop: ${dev.error}`);
      const patch = dev.out?.patch;

      // 3. Validate in the trusted job: artefact integrity, then content rules.
      const check = validatePatch(patch, policy);
      if (dev.out?.digest !== check.digest) return fail("artefact digest mismatch");
      if (!check.ok) return fail(`patch rejected: ${check.violations.join("; ")}`);

      // 4. Publish: deterministic, no model, only the agent branch.
      if (!on()) return stop("publish");
      const published = await repo.publish({ order, key, cycle, patch, files: check.files });
      if (JSON.stringify([...published.changedFiles].sort()) !== JSON.stringify(check.files)) return fail("published files differ from validated files");
      const headSha = published.headSha;

      // 5. Checks run outside the agents, without secrets or a write token.
      const checks = await repo.runChecks({ headSha });
      if (checks?.green !== true) return fail("checks failed");
      ledger.setStatus(order.id, "aeo:in-review", { headSha }, attempt);
      log("aeo:in-review", headSha.slice(0, 7));

      // 6. Review: second provider, read-only, no write permission of any kind.
      const rev = await paid("review", cycle, () => agents.review({ order, headSha, files: check.files }));
      if (rev.stopped) return stop("review");
      if (rev.refused) return fail(rev.refused);
      if (rev.error) return fail(`review: ${rev.error}`);
      const verdict = parseVerdict(rev.out?.verdict, headSha);
      if (!verdict.ok) return fail(`review: ${verdict.reason}`);

      // 7. The verdict is published by a separate deterministic step, not by the reviewer.
      if (!on()) return stop("verdict publication");
      await repo.publishVerdict({ order, key, headSha, verdict: verdict.verdict, findings: verdict.findings });

      if (verdict.verdict === "APPROVE") {
        if (!on()) return stop("merge decision");
        const merge = automergeDecision({
          killSwitchOn: on(),
          qualifiedScope: policy.automerge === true,
          verdict: verdict.verdict,
          headSha: await repo.headOf(key),
          reviewedSha: headSha,
          ciGreen: checks.green,
          pathsWithinPolicy: true,
          baseMoved: (await repo.baseHead()) !== order.baseSha,
          mainProtected: config.mainProtected === true,
          publishEffectUnknown: config.publishEffectKnown !== true,
        });
        log("merge", merge.wouldMerge ? "automerge would proceed (simulated)" : "left to the product owner");
        return end("aeo:approved", { headSha, merge });
      }
      if (verdict.verdict === "REJECT") return end("aeo:escalated", { headSha, reason: "rejected by reviewer" });
      try { ledger.nextCycle(order.id, attempt); }
      catch (e) { if (!(e instanceof RefusedError)) throw e; return end("aeo:escalated", { headSha, reason: "rework limit reached" }); }
      findings = verdict.findings;
      ledger.setStatus(order.id, "running", {}, attempt);
      log("aeo:running", `rework ${ledger.snapshot().orders[order.id].cycles}`);
    }
  } catch (e) {
    // Any unexpected error ends the order in a defined state; held reservations are charged.
    return fail(`unexpected: ${e?.message ?? e}`);
  }
}
