// The agent step (develop or review). It runs trusted code at the authorised
// commit with a read-only token. Before any request it proves that it is the
// one execution this reservation was made for. It never writes the ledger.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256, normalizePatch } from "./validate-patch.mjs";

export const MODEL = { develop: "claude-sonnet-5-5", review: "gpt-6.1-sol" };
export const MAX_MICRO = { develop: 4_000_000, review: 1_500_000 };
export const MAX_OUTPUT_TOKENS = { develop: 8000, review: 2000 };
export const TIMEOUT_MS = 120_000;
/**
 * Reasons for which it is certain that no MODEL request left the process.
 * The first group sent nothing at all. For the second group the token count request was sent, or
 * may have been: the ledger books it (see settle in run.mjs) and never treats it as free.
 */
export const NOTHING_SENT = ["rerun", "grant", "ledger", "kill-switch", "no-key", "input-limit"];
export const COUNT_SENT = ["count", "input-limit-count", "bound", "stop-after-count", "ledger-after-count"];
export const NOSEND = [...NOTHING_SENT, ...COUNT_SENT];
/** The model request is not sent because of a stop signal (reported as stopped, not as failed). */
export const STOPPED = ["kill-switch", "stop-after-count"];

export function readTree(base, paths, cap = 60_000) {
  const files = []; let used = 0;
  const walk = (rel) => {
    const abs = join(base, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) { for (const n of readdirSync(abs).sort()) walk(join(rel, n)); return; }
    const content = readFileSync(abs, "utf8");
    if ((used += Buffer.byteLength(content)) <= cap) files.push({ path: rel, content });
  };
  paths.forEach(walk);
  return files;
}

/**
 * @param {object} p
 * @param {"develop"|"review"} p.kind
 * @param {object} p.env                 environment of the job
 * @param {string} p.root                trusted checkout (authorised commit)
 * @param {string} p.work                work directory of this job
 * @param {()=>object} p.readLedger      read-only snapshot of the central ledger; throws if unreadable
 * @param {()=>boolean} p.stopRequested  live check of the stop signal; true also when it cannot be checked
 * @param {object} p.order, p.policy     re-derived from the manifest by the caller
 * @param {Function} [p.mock]            mock model for mock mode
 * @param {Function} [p.fetchImpl]       transport (tests)
 * @returns outputs for the next, trusted job
 */
export async function runAgent({ kind, env, root, work, readLedger, stopRequested, order, policy, mock, fetchImpl }) {
  mkdirSync(join(work, "out"), { recursive: true });
  const file = join(work, "out", kind === "develop" ? "change.patch" : "verdict.json");
  writeFileSync(file, "");
  const none = (nosend, error) => ({ sent: "false", ok: "false", nosend, error: String(error).slice(0, 200) });
  const cycle = Number(env.AEO_CYCLE), fence = Number(env.AEO_FENCE), rid = env.AEO_RID, key = env.AEO_KEY;

  // 1. Never on a re-run. A re-run job would reuse the outputs of an earlier attempt.
  if (env.GITHUB_RUN_ATTEMPT !== "1") return none("rerun", `run attempt '${env.GITHUB_RUN_ATTEMPT ?? ""}' is not the first; start a new run`);
  // 2. The permission handed over by the gate must be for exactly this run, attempt, kind, cycle and reservation.
  const expectRid = `${key}:a${fence}:${kind}:${cycle}`;
  if (!Number.isSafeInteger(cycle) || !Number.isSafeInteger(fence) || rid !== expectRid || env.AEO_GRANT !== `${env.GITHUB_RUN_ID}:1:${kind}:${cycle}:${rid}`) return none("grant", "execution permission does not match this job");
  // 3. The reservation must really be held in the central ledger, for this run, and the order must be current.
  const want = kind === "develop" ? "running" : "aeo:in-review";
  /** @returns {{o: object}|{refused: string}} read fresh from the central ledger every time */
  const held = () => {
    let state;
    try { state = readLedger(); } catch (e) { return { refused: `ledger not readable: ${e.message}` }; }
    const r = state.reservations?.[rid], o = state.orders?.[order.id];
    if (!r || r.state !== "held" || r.orderId !== order.id || r.maxMicro !== MAX_MICRO[kind]
      || r.meta?.runId !== env.GITHUB_RUN_ID || r.meta?.runAttempt !== "1" || r.meta?.kind !== kind || r.meta?.cycle !== cycle
      || !o || o.attempt !== fence || o.key !== key || o.status !== want || o.cycles !== cycle || o.run?.codeSha !== env.GITHUB_SHA
      || state.budget?.locked) return { refused: "no held reservation for this execution" };
    return { o };
  };
  const first = held();
  if (first.refused) return none("ledger", first.refused);
  const o = first.o;
  // 4. Stop signals, read as late as possible. AEO_ENABLED is the value this job started with - a
  //    snapshot that cannot change while the job runs. The live signal is the stop branch.
  if (env.AEO_ENABLED !== "true") return none("kill-switch", "kill switch is off");
  const stopped = () => { try { return stopRequested() !== false; } catch { return true; } };
  if (stopped()) return none("kill-switch", "stop signal is set or could not be checked");
  // 5. Once more between the token count and the model request: the count takes time, and it is the
  //    last moment at which a stop or a lost reservation can still prevent the paid request.
  const beforeInference = () => {
    const again = held();
    if (again.refused) return { nosend: "ledger-after-count", error: again.refused };
    if (again.o.headSha !== o.headSha) return { nosend: "ledger-after-count", error: "the order moved while the tokens were counted" };
    if (stopped()) return { nosend: "stop-after-count", error: "stop signal is set or could not be checked" };
    return null;
  };

  let res;
  if (env.AEO_MODE !== "real") {
    res = await mock({ kind, cycle, order, headSha: o.headSha });
  } else {
    try {
      if (kind === "develop") {
        const { callAnthropic } = await import("./adapters/anthropic.mjs");
        // First cycle: the authorised commit. Rework: the tree of the last reviewed commit.
        const tree = cycle === 0 ? root : env.AEO_AGENT_TREE;
        if (cycle > 0 && (!o.headSha || env.AEO_AGENT_TREE_SHA !== o.headSha)) return none("ledger", "rework tree is not the last reviewed commit");
        const user = JSON.stringify({ order, allowedPaths: policy.allow, findings: o.findings ?? [], files: readTree(tree, policy.allow.map((a) => a.replace(/\/\*\*$/, ""))) });
        res = await callAnthropic({ apiKey: env.ANTHROPIC_API_KEY, model: MODEL.develop, system: readFileSync(join(root, "tools/aeo/instructions/developer.md"), "utf8"), user, maxOutputTokens: MAX_OUTPUT_TOKENS.develop, reservedMicro: MAX_MICRO.develop, timeoutMs: TIMEOUT_MS, fetchImpl, beforeInference });
      } else {
        const { callOpenAI } = await import("./adapters/openai.mjs");
        if (!o.headSha || env.AEO_AGENT_TREE_SHA !== o.headSha) return none("ledger", "review tree is not the published commit");
        // The whole change of the order against its base, not only the last patch.
        const files = (o.cumulative ?? []).filter((f) => f.status !== "D").map((f) => f.path);
        const user = JSON.stringify({ order, reviewedSha: o.headSha, changed: o.cumulative ?? [], files: readTree(env.AEO_AGENT_TREE, files) });
        res = await callOpenAI({ apiKey: env.OPENAI_API_KEY, model: MODEL.review, system: readFileSync(join(root, "tools/aeo/instructions/reviewer.md"), "utf8"), user, maxOutputTokens: MAX_OUTPUT_TOKENS.review, reservedMicro: MAX_MICRO.review, timeoutMs: TIMEOUT_MS, fetchImpl, beforeInference });
      }
    } catch (e) {
      const counted = Number.isSafeInteger(e?.counted) ? String(e.counted) : "";
      if (e?.requestSent === false) {
        // No model request. An unknown reason is treated as "count sent" so that it is never free by accident.
        const why = NOSEND.includes(e.nosend) ? e.nosend : "count";
        return { ...none(why, e.message), counted: NOTHING_SENT.includes(why) ? "" : counted };
      }
      // Sent, but no usable answer. Usage is passed on when the provider reported it.
      return { sent: "true", ok: "false", error: String(e?.message ?? "error").slice(0, 200), counted, usage: e?.usage ? Buffer.from(JSON.stringify(e.usage)).toString("base64") : "" };
    }
  }
  // A developer answer is normalised before it is stored and before its digest is computed: a missing
  // final line feed is added, nothing else (see normalizePatch). A verdict is stored as it came.
  const { text, changed } = kind === "develop" ? normalizePatch(res.text) : { text: res.text, changed: false };
  writeFileSync(file, text);
  return {
    sent: "true", ok: "true", usage: Buffer.from(JSON.stringify(res.usage ?? null)).toString("base64"),
    counted: Number.isSafeInteger(res.counted) ? String(res.counted) : "", digest: res.digest ?? sha256(text),
    // Not an output for the next job: only said in this job's log.
    normalized: changed ? "final line feed added" : "",
  };
}
