// Evidence from an ended run: its job logs, fetched from the GitHub API and read as data.
//
// A correction of a booking (run.mjs, step "correct") is only made with the usage and the token
// count that the ended run itself wrote into its log. This module fetches those logs and looks
// the values up. Two rules:
//   - A log is bytes. It is written to a file unchanged, hashed, and searched line by line with
//     fixed patterns. Nothing from a log is ever executed, printed raw or handed to a shell, and
//     no tool that interprets or refuses terminal control sequences sits in between. (The first
//     version piped the log through the GitHub CLI and sed; a CLI that refuses output with escape
//     sequences made every log "not found" without saying so.)
//   - "Could not fetch" and "fetched, but the values are not there" are different answers and are
//     reported as such, with the HTTP status and the job they belong to.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const API = "https://api.github.com";
export const MAX_LOG_BYTES = 20_000_000;
export const MANIFEST = "manifest.json";
const TIMEOUT_MS = 60_000;

export class RetrievalError extends Error {}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const host = (url) => { try { return new URL(url).host; } catch { return "unreadable address"; } };

async function get(fetchImpl, url, headers, what) {
  let res;
  try { res = await fetchImpl(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch (e) { throw new RetrievalError(`${what}: no answer from ${host(url)} (${String(e?.name ?? "error")})`); }
  return res;
}

async function body(res, what) {
  let bytes;
  try { bytes = Buffer.from(await res.arrayBuffer()); }
  catch (e) { throw new RetrievalError(`${what}: the answer could not be read (${String(e?.name ?? "error")})`); }
  if (bytes.byteLength > MAX_LOG_BYTES) throw new RetrievalError(`${what}: ${bytes.byteLength} bytes is above the limit of ${MAX_LOG_BYTES}`);
  return bytes;
}

const hint = (status) => (status === 401 ? " - the token was not accepted"
  : status === 403 ? " - the job's token may lack 'actions: read', or the rate limit is reached"
  : status === 404 ? " - no such run or job in this repository, or the token cannot see it"
  : status === 410 ? " - the logs have expired and were deleted" : "");

/**
 * Fetches the run and the log of every job of it that ran, into `dir`.
 * The token is sent to api.github.com only. The log itself is served from a storage address the
 * API redirects to; that request is made without the token.
 * @returns {{repo, runId, status, conclusion, jobs: {id, name, conclusion, bytes, sha256, file}[]}}
 * @throws {RetrievalError} with the step and the HTTP status when anything cannot be fetched
 */
export async function fetchOldRunLogs({ repo, runId, token, dir, fetchImpl = globalThis.fetch }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "")) throw new RetrievalError("repository name not usable");
  if (!/^[0-9]{1,20}$/.test(runId ?? "")) throw new RetrievalError("old_run_id must be a number");
  if (!token) throw new RetrievalError("no token to read the old run with");
  const auth = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aeo-old-run" };
  const json = async (url, what) => {
    const res = await get(fetchImpl, url, auth, what);
    if (res.status !== 200) throw new RetrievalError(`${what}: HTTP ${res.status}${hint(res.status)}`);
    try { return JSON.parse((await body(res, what)).toString("utf8")); } catch (e) { if (e instanceof RetrievalError) throw e; throw new RetrievalError(`${what}: the answer is not JSON`); }
  };

  const run = await json(`${API}/repos/${repo}/actions/runs/${runId}`, "run");
  if (String(run?.id) !== runId) throw new RetrievalError("run: the answer is for another run");
  const list = await json(`${API}/repos/${repo}/actions/runs/${runId}/jobs?per_page=100&filter=all`, "job list");
  if (!Array.isArray(list?.jobs)) throw new RetrievalError("job list: unexpected answer");
  if (Number(list.total_count) > list.jobs.length) throw new RetrievalError(`job list: ${list.total_count} jobs, only ${list.jobs.length} listed`);

  mkdirSync(dir, { recursive: true });
  const jobs = [];
  for (const j of list.jobs) {
    if (!Number.isSafeInteger(j?.id) || String(j.run_id) !== runId) throw new RetrievalError("job list: an entry does not belong to this run");
    if (j.conclusion === "skipped" || j.status !== "completed") continue; // a job that did not run has no log
    const what = `log of job ${j.id}`;
    const first = await get(fetchImpl, `${API}/repos/${repo}/actions/jobs/${j.id}/logs`, auth, what);
    let res = first, where = what;
    if ([301, 302, 303, 307, 308].includes(first.status)) {
      const location = first.headers.get("location") ?? "";
      let target;
      try { target = new URL(location); } catch { throw new RetrievalError(`${what}: redirect without a usable address`); }
      if (target.protocol !== "https:") throw new RetrievalError(`${what}: redirect to a non-https address`);
      // No token here: the storage address carries its own short-lived signature.
      where = `${what} (storage ${target.host})`;
      res = await get(fetchImpl, target.href, { "user-agent": "aeo-old-run" }, where);
    }
    if (res.status !== 200) throw new RetrievalError(`${where}: HTTP ${res.status}${res === first ? hint(res.status) : " from the log storage"}`);
    const bytes = await body(res, what);
    if (bytes.byteLength === 0) throw new RetrievalError(`${what}: empty`);
    const file = `job-${j.id}.log`;
    writeFileSync(join(dir, file), bytes);
    jobs.push({ id: j.id, name: String(j.name ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 120), conclusion: String(j.conclusion ?? "").slice(0, 20), bytes: bytes.byteLength, sha256: sha256(bytes), file });
  }
  if (jobs.length === 0) throw new RetrievalError("the run has no job with a log");
  const manifest = { repo, runId, status: String(run.status ?? ""), conclusion: String(run.conclusion ?? ""), jobs };
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
  return manifest;
}

// ---- reading a log as data ----------------------------------------------------

const KEYS = {
  AEO_RID: /^[0-9a-f]{16}:a[0-9]{1,6}:(develop|review):[0-9]{1,3}$/,
  AEO_USAGE: /^[A-Za-z0-9+/=]{1,4000}$/,
  AEO_COUNTED: /^[0-9]{1,9}$/,
};
// A line of the runner's own listing of a step's environment: timestamp, exactly two spaces, NAME: value.
const ENV_LINE = /^(?:\uFEFF)?[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z {3}(AEO_RID|AEO_USAGE|AEO_COUNTED): (.*)$/;

/**
 * The values a job log reports for the three names, each as the set of distinct well-formed values.
 * Lines are taken as text between line feeds; a carriage return at the end is dropped. A line that
 * contains any control character (an escape sequence, for instance) is never an environment line.
 */
export function reportedValues(bytes) {
  const found = { AEO_RID: new Set(), AEO_USAGE: new Set(), AEO_COUNTED: new Set() };
  const text = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes);
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const m = ENV_LINE.exec(line);
    if (!m) continue;
    const value = m[2].trimEnd();
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(value) || !KEYS[m[1]].test(value)) continue;
    found[m[1]].add(value);
  }
  return found;
}

/**
 * Looks for the job log in which the run reported exactly this reservation, this usage and this
 * count - each of the three with one single value in that log, so that a log with two different
 * usages proves nothing.
 * @param {{id:number, name:string, sha256:string, bytes:Buffer}[]} logs
 * @returns {{proof: null|{jobId:number, logSha256:string}, seen: string[]}} `seen` says per job what was found
 */
export function findProof(logs, { rid, usage, counted }) {
  const seen = [];
  let proof = null;
  for (const log of logs) {
    const v = reportedValues(log.bytes);
    const one = (set, want) => (set.size === 0 ? "absent" : set.size > 1 ? `ambiguous (${set.size} values)` : set.has(want) ? "matches" : "differs");
    const r = one(v.AEO_RID, rid), u = one(v.AEO_USAGE, usage), c = one(v.AEO_COUNTED, counted);
    seen.push(`job ${log.id} (${log.name}): reservation ${r}, usage ${u}, count ${c}`);
    if (r === "matches" && u === "matches" && c === "matches" && proof === null) proof = { jobId: log.id, logSha256: log.sha256 };
  }
  return { proof, seen };
}

/**
 * Reads back what `fetchOldRunLogs` wrote, and checks that every file is still the one that was fetched.
 * @returns {{manifest: object, logs: {id, name, sha256, bytes}[]}}
 * @throws {RetrievalError}
 */
export function loadOldRunLogs(dir) {
  if (!dir || !existsSync(join(dir, MANIFEST))) throw new RetrievalError("the logs of the ended run were not fetched (step old-run-logs did not run or failed)");
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")); } catch { throw new RetrievalError("the list of fetched logs is not readable"); }
  if (!Array.isArray(manifest?.jobs) || manifest.jobs.length === 0) throw new RetrievalError("the list of fetched logs is empty");
  const logs = manifest.jobs.map((j) => {
    if (!/^job-[0-9]+\.log$/.test(j?.file ?? "") || j.file !== `job-${j.id}.log`) throw new RetrievalError("the list of fetched logs names an unexpected file");
    let bytes;
    try { bytes = readFileSync(join(dir, j.file)); } catch { throw new RetrievalError(`log of job ${j.id} is missing`); }
    if (sha256(bytes) !== j.sha256 || bytes.byteLength !== j.bytes) throw new RetrievalError(`log of job ${j.id} is not the file that was fetched`);
    return { id: j.id, name: String(j.name ?? ""), sha256: j.sha256, bytes };
  });
  return { manifest, logs };
}
