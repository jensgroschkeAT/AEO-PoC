// AEO-05c - the logs of an ended run as evidence. The first correction attempt found nothing
// although the values stood in the log: the log was piped through the GitHub CLI, the CLI's error
// was thrown away, and "could not fetch" looked like "not there". L1 uses lines of that very log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { API, MANIFEST, MAX_LOG_BYTES, RetrievalError, fetchOldRunLogs, findProof, loadOldRunLogs, reportedValues } from "../old-run.mjs";

const REAL_LOG = readFileSync(fileURLToPath(new URL("./fixtures/old-run-publish-job.txt", import.meta.url)));
const RID = "83773e68ac03da9e:a1:develop:0", COUNTED = "762";
const USAGE = Buffer.from(JSON.stringify({ input_tokens: 762, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 676, output_tokens_details: { thinking_tokens: 377 }, service_tier: "standard", inference_geo: "global", speed: "standard" })).toString("base64");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const T = "2026-12-17T09:59:54.8859563Z";
const env = (name, value, ts = T) => `${ts}   ${name}: ${value}`;
const logOf = (...lines) => Buffer.from(lines.join("\n") + "\n");
const three = (rid = RID, usage = USAGE, counted = COUNTED) => [env("AEO_RID", rid), env("AEO_USAGE", usage), env("AEO_COUNTED", counted)];
const asLog = (bytes, id = 7, name = "publish") => ({ id, name, sha256: sha(bytes), bytes });
const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail("should have failed"); };

test("L1 the real publish log - escape sequences included - yields exactly the reservation, the usage and the count", () => {
  assert.ok(REAL_LOG.includes(0x1b), "the fixture keeps the runner's colour sequences");
  assert.ok(REAL_LOG.toString("latin1").includes("\x1b[36;1mnode tools/aeo/run.mjs publish\x1b[0m"));
  const v = reportedValues(REAL_LOG);
  assert.deepEqual([[...v.AEO_RID], [...v.AEO_USAGE], [...v.AEO_COUNTED]], [[RID], [USAGE], [COUNTED]]);
  const { proof, seen } = findProof([asLog(REAL_LOG, 154212751782)], { rid: RID, usage: USAGE, counted: COUNTED });
  assert.deepEqual(proof, { jobId: 154212751782, logSha256: sha(REAL_LOG) });
  assert.deepEqual(seen, ["job 154212751782 (publish): reservation matches, usage matches, count matches"]);
});

test("L2 a log is data: only the runner's own environment lines count, and a line with a control character never does", () => {
  const none = (...lines) => { const v = reportedValues(logOf(...lines)); return v.AEO_RID.size + v.AEO_USAGE.size + v.AEO_COUNTED.size; };
  assert.equal(none(...three()), 3);
  // Not the runner's listing: printed by a program, part of a command, another indentation, no timestamp.
  assert.equal(none(`${T} AEO: usage AEO_USAGE: ${USAGE}`, `${T} AEO_USAGE: ${USAGE}`, `${T}  AEO_USAGE: ${USAGE}`, `${T}    AEO_USAGE: ${USAGE}`, `  AEO_USAGE: ${USAGE}`,
    `${T} \x1b[36;1mecho "  AEO_USAGE: ${USAGE}"\x1b[0m`, `${T} ##[group]  AEO_USAGE: ${USAGE}`, `${T}   XAEO_USAGE: ${USAGE}`, `${T}   AEO_USAGE_OLD: ${USAGE}`), 0);
  // Control characters and escape sequences inside a value, values of the wrong shape.
  assert.equal(none(env("AEO_USAGE", `${USAGE}\x1b[0m`), env("AEO_USAGE", `\x1b]0;title\x07${USAGE}`), env("AEO_USAGE", `${USAGE}\x00`), env("AEO_USAGE", "$(rm -rf /)"), env("AEO_USAGE", "a b"),
    env("AEO_RID", "83773e68ac03da9e:a1:develop:0; id"), env("AEO_RID", "../../etc"), env("AEO_COUNTED", "762 "), env("AEO_COUNTED", "-1"), env("AEO_COUNTED", "7e2"), env("AEO_USAGE", "")), 1, "only the count with a trailing blank is a value (blanks at the end are dropped)");
  // Windows line ends and a byte-order mark at the start are tolerated.
  const crlf = Buffer.from(`\uFEFF${three().join("\r\n")}\r\n`);
  assert.deepEqual([...reportedValues(crlf).AEO_RID], [RID]);
  assert.equal(findProof([asLog(crlf)], { rid: RID, usage: USAGE, counted: COUNTED }).proof !== null, true);
  // Bytes that are not text do not break the reading.
  assert.doesNotThrow(() => reportedValues(Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0a]), logOf(...three())])));
});

test("L3 the proof needs all three in one job log, each with a single value", () => {
  const want = { rid: RID, usage: USAGE, counted: COUNTED };
  const other = Buffer.from("{}").toString("base64");
  for (const [name, logs, expectSeen] of [
    ["another usage", [asLog(logOf(...three(RID, other)))], /usage differs/],
    ["another count", [asLog(logOf(...three(RID, USAGE, "763")))], /count differs/],
    ["another reservation", [asLog(logOf(...three("83773e68ac03da9e:a1:review:0")))], /reservation differs/],
    ["two different usages in one log", [asLog(logOf(...three(), env("AEO_USAGE", other)))], /usage ambiguous \(2 values\)/],
    ["the three spread over two jobs", [asLog(logOf(env("AEO_RID", RID)), 1, "gate"), asLog(logOf(env("AEO_USAGE", USAGE), env("AEO_COUNTED", COUNTED)), 2, "publish")], /reservation absent/],
    ["no such lines at all", [asLog(logOf(`${T} hello`))], /reservation absent, usage absent, count absent/],
  ]) {
    const r = findProof(logs, want);
    assert.equal(r.proof, null, name);
    assert.match(r.seen.join("\n"), expectSeen, name);
  }
  // The same value twice (every step of a job lists its environment) is one value.
  assert.ok(findProof([asLog(logOf(...three(), ...three()))], want).proof);
  // Several jobs: the one that reports it is named.
  assert.deepEqual(findProof([asLog(logOf(`${T} x`), 1, "authorize"), asLog(REAL_LOG, 2, "publish")], want).proof, { jobId: 2, logSha256: sha(REAL_LOG) });
});

// ---- fetching ---------------------------------------------------------------------
const REPO = "example-owner/example-repo", RUN = "50026243855";
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
const job = (id, name, over = {}) => ({ id, run_id: Number(RUN), name, status: "completed", conclusion: "success", ...over });
/** GitHub as the step sees it: answers by address, records every request. */
function github(over = {}) {
  const seen = [];
  const routes = {
    [`${API}/repos/${REPO}/actions/runs/${RUN}`]: () => json(200, { id: Number(RUN), status: "completed", conclusion: "failure" }),
    [`${API}/repos/${REPO}/actions/runs/${RUN}/jobs?per_page=100&filter=all`]: () => json(200, { total_count: 3, jobs: [job(11, "authorize"), job(12, "publish", { conclusion: "failure" }), job(13, "review", { conclusion: "skipped" })] }),
    [`${API}/repos/${REPO}/actions/jobs/11/logs`]: () => redirect("https://logs.storage.example/a?sig=1"),
    [`${API}/repos/${REPO}/actions/jobs/12/logs`]: () => redirect("https://logs.storage.example/b?sig=2"),
    "https://logs.storage.example/a?sig=1": () => new Response(logOf(`${T} \x1b[36;1mstart\x1b[0m`)),
    "https://logs.storage.example/b?sig=2": () => new Response(REAL_LOG),
    ...over,
  };
  const f = async (url, init) => { seen.push({ url, init }); const r = routes[url]; if (!r) return json(404, { message: "Not Found" }); const v = r(); if (v instanceof Error) throw v; return v; };
  f.seen = seen;
  return f;
}
const fetchInto = (fetchImpl, over = {}) => { const dir = mkdtempSync(join(tmpdir(), "aeo-old-run-")); return { dir, run: fetchOldRunLogs({ repo: REPO, runId: RUN, token: "job-token-123", dir, fetchImpl, ...over }) }; };

test("L4 fetch: every log of a job that ran is written unchanged; the token goes to the API only", async () => {
  const gh = github();
  const { dir, run } = fetchInto(gh);
  const m = await run;
  assert.deepEqual([m.repo, m.runId, m.status, m.conclusion, m.jobs.map((j) => [j.id, j.name, j.file])], [REPO, RUN, "completed", "failure", [[11, "authorize", "job-11.log"], [12, "publish", "job-12.log"]]]);
  assert.ok(readFileSync(join(dir, "job-12.log")).equals(REAL_LOG), "byte for byte, escape sequences included");
  assert.deepEqual([m.jobs[1].bytes, m.jobs[1].sha256], [REAL_LOG.byteLength, sha(REAL_LOG)]);
  assert.deepEqual(readdirSync(dir).sort(), ["job-11.log", "job-12.log", MANIFEST]);
  for (const { url, init } of gh.seen) {
    assert.equal(init.redirect, "manual", url);
    if (url.startsWith(API)) assert.equal(init.headers.authorization, "Bearer job-token-123", url);
    else assert.equal(JSON.stringify(init.headers).includes("job-token-123") || "authorization" in init.headers, false, `no token to ${url}`);
  }
  assert.equal(gh.seen.some((s) => s.url.includes("/jobs/13/")), false, "a skipped job has no log and is not asked for");
  // What was fetched is what the correction reads - and it finds the proof.
  const back = loadOldRunLogs(dir);
  assert.deepEqual(findProof(back.logs, { rid: RID, usage: USAGE, counted: COUNTED }).proof, { jobId: 12, logSha256: sha(REAL_LOG) });
});

test("L5 a log that cannot be fetched is an error with its step and status - never 'not found in the log'", async () => {
  const jobs = `${API}/repos/${REPO}/actions/runs/${RUN}/jobs?per_page=100&filter=all`, log12 = `${API}/repos/${REPO}/actions/jobs/12/logs`, runUrl = `${API}/repos/${REPO}/actions/runs/${RUN}`;
  for (const [name, over, message] of [
    ["run: token not accepted", { [runUrl]: () => json(401, {}) }, /^run: HTTP 401 - the token was not accepted$/],
    ["run: not visible", { [runUrl]: () => json(404, {}) }, /^run: HTTP 404 - no such run or job/],
    ["run: another run answers", { [runUrl]: () => json(200, { id: 1, status: "completed" }) }, /^run: the answer is for another run$/],
    ["job list: no permission", { [jobs]: () => json(403, {}) }, /^job list: HTTP 403 - the job's token may lack 'actions: read'/],
    ["job list: not JSON", { [jobs]: () => new Response("<html>") }, /^job list: the answer is not JSON$/],
    ["job list: incomplete", { [jobs]: () => json(200, { total_count: 140, jobs: [job(11, "a")] }) }, /^job list: 140 jobs, only 1 listed$/],
    ["job list: job of another run", { [jobs]: () => json(200, { total_count: 1, jobs: [job(11, "a", { run_id: 5 })] }) }, /does not belong to this run/],
    ["job list: nothing ran", { [jobs]: () => json(200, { total_count: 1, jobs: [job(13, "x", { conclusion: "skipped" })] }) }, /^the run has no job with a log$/],
    ["log: expired", { [log12]: () => json(410, {}) }, /^log of job 12: HTTP 410 - the logs have expired and were deleted$/],
    ["log: no permission", { [log12]: () => json(403, {}) }, /^log of job 12: HTTP 403/],
    ["log: redirect without address", { [log12]: () => new Response(null, { status: 302 }) }, /^log of job 12: redirect without a usable address$/],
    ["log: redirect to http", { [log12]: () => redirect("http://logs.storage.example/b") }, /^log of job 12: redirect to a non-https address$/],
    ["log: storage refuses", { "https://logs.storage.example/b?sig=2": () => new Response("AuthenticationFailed", { status: 403 }) }, /^log of job 12 \(storage logs\.storage\.example\): HTTP 403 from the log storage$/],
    ["log: storage unreachable", { "https://logs.storage.example/b?sig=2": () => new TypeError("fetch failed") }, /^log of job 12 \(storage logs\.storage\.example\): no answer from logs\.storage\.example \(TypeError\)$/],
    ["log: empty", { "https://logs.storage.example/b?sig=2": () => new Response("") }, /^log of job 12: empty$/],
    ["log: too large", { "https://logs.storage.example/b?sig=2": () => new Response(Buffer.alloc(MAX_LOG_BYTES + 1, 0x41)) }, /^log of job 12: \d+ bytes is above the limit/],
    ["API unreachable", { [runUrl]: () => new TypeError("fetch failed") }, /^run: no answer from api\.github\.com \(TypeError\)$/],
  ]) {
    const { dir, run } = fetchInto(github(over));
    const e = await caught(run);
    assert.ok(e instanceof RetrievalError, `${name}: ${e}`);
    assert.match(e.message, message, name);
    assert.equal(e.message.includes("job-token-123"), false, name);
    assert.equal(existsSync(join(dir, MANIFEST)), false, `${name}: no list of logs is written for a failed fetch`);
    assert.throws(() => loadOldRunLogs(dir), /were not fetched/, `${name}: the correction then has no evidence, and says so`);
  }
  for (const [over, message] of [[{ token: "" }, /no token/], [{ runId: "50026243855; id" }, /must be a number/], [{ runId: "" }, /must be a number/], [{ repo: "a/b/c" }, /repository name/]]) {
    const gh = github();
    assert.match((await caught(fetchInto(gh, over).run)).message, message);
    assert.equal(gh.seen.length, 0, "nothing is requested");
  }
});

test("L6 what the correction reads must be the files that were fetched", async () => {
  const { dir, run } = fetchInto(github());
  await run;
  assert.equal(loadOldRunLogs(dir).logs.length, 2);
  // A log changed after the fetch (here: the usage swapped for another) is refused before it is read.
  const file = join(dir, "job-12.log");
  writeFileSync(file, Buffer.from(readFileSync(file).toString("latin1").replace(USAGE, Buffer.from("{}").toString("base64")), "latin1"));
  assert.throws(() => loadOldRunLogs(dir), /log of job 12 is not the file that was fetched/);
  writeFileSync(file, REAL_LOG);
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
  for (const [change, message] of [[(m) => { m.jobs[1].file = "../../etc/passwd"; }, /unexpected file/], [(m) => { m.jobs[1].file = "job-11.log"; }, /unexpected file/], [(m) => { m.jobs = []; }, /is empty/], [(m) => { m.jobs[0].id = 99; m.jobs[0].file = "job-99.log"; }, /log of job 99 is missing/]]) {
    const m = structuredClone(manifest); change(m);
    writeFileSync(join(dir, MANIFEST), JSON.stringify(m));
    assert.throws(() => loadOldRunLogs(dir), message);
  }
  writeFileSync(join(dir, MANIFEST), "not json");
  assert.throws(() => loadOldRunLogs(dir), /not readable/);
  assert.throws(() => loadOldRunLogs(""), /were not fetched/);
});
