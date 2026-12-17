// Properties of the two workflow files that must never regress.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { render } from "../gen-workflows.mjs";

const read = (n) => readFileSync(fileURLToPath(new URL(`../../../.github/workflows/${n}`, import.meta.url)), "utf8");
const orch = read("aeo-orchestrator.yml"), mock = read("aeo-mock.yml");
/** Splits a workflow into its jobs (two-space indented keys under "jobs:"). */
const jobs = (text) => Object.fromEntries(text.split(/\njobs:\n/)[1].split(/\n(?=  [a-z0-9_]+:\n)/).map((j) => [j.match(/^ {2}([a-z0-9_]+):/)[1], j]));

test("W1 the checked-in workflow files are exactly what the generator produces", () => {
  const g = render();
  assert.equal(orch, g["aeo-orchestrator.yml"]);
  assert.equal(mock, g["aeo-mock.yml"]);
});
test("W2 the orchestrator starts only by dispatch; the mock only on pull requests", () => {
  assert.match(orch, /\non:\n  workflow_dispatch:\n/);
  for (const t of ["pull_request", "issue_comment", "issues:", "push:", "schedule:", "workflow_run", "repository_dispatch", "pull_request_target"]) assert.equal(orch.split("\njobs:\n")[0].includes(`  ${t}`), false, t);
  assert.match(mock, /\non:\n  pull_request:\n/);
  assert.equal(mock.includes("workflow_dispatch"), false);
});
test("W3 the pull-request mock references no secret, no environment and has no write permission", () => {
  assert.equal(/secrets\./.test(mock), false);
  assert.equal(/\benvironment:/.test(mock), false);
  assert.equal(/contents: write|pull-requests:|issues:|actions:|id-token:/.test(mock), false);
  assert.equal(/github\.token|GH_TOKEN/.test(mock), false, "not even the job token is used");
});
test("W4 agent jobs are read-only; model keys appear only there, only for real mode, behind the environment", () => {
  for (const [id, j] of Object.entries(jobs(orch))) {
    const isAgent = /_(develop|review)$/.test(id);
    if (isAgent) {
      assert.match(j, /permissions:\n {6}contents: read\n/, id);
      assert.match(j, /environment: \$\{\{ inputs\.mode == 'real' && 'aeo-live' \|\| '' \}\}/, id);
      assert.match(j, /(ANTHROPIC|OPENAI)_API_KEY: \$\{\{ inputs\.mode == 'real' && secrets\.(ANTHROPIC|OPENAI)_API_KEY \|\| '' \}\}/, id);
    } else if (id !== "preflight") {
      assert.equal(/secrets\./.test(j), false, `${id} must not see a model key`);
    }
    assert.equal(/pull-requests:|issues: write|id-token:/.test(j), false, id);
  }
  assert.equal((orch.match(/secrets\./g) ?? []).length, 4 * 2 + 2, "eight agent jobs and the preflight");
});
test("W5 the kill switch is read by every job itself and never handed down as an output", () => {
  for (const [id, j] of Object.entries(jobs(orch))) assert.match(j, /AEO_ENABLED: \$\{\{ vars\.AEO_ENABLED \}\}/, id);
  assert.equal(/outputs\.enabled|outputs\.starters/.test(orch), false);
});
test("W6 actions are pinned to full commits, credentials are not persisted, every job has a timeout", () => {
  for (const text of [orch, mock]) {
    for (const u of text.match(/uses: .*/g)) assert.match(u, /@[0-9a-f]{40} # v\d/, u);
    assert.equal((text.match(/actions\/checkout@/g) ?? []).length, (text.match(/persist-credentials: false/g) ?? []).length);
    for (const [id, j] of Object.entries(jobs(text))) assert.match(j, /timeout-minutes: 10\n/, id);
  }
});
test("W7 nothing labels, comments or merges", () => {
  for (const text of [orch, mock]) assert.equal(/gh pr |gh issue |pulls\/|\/merge|add-label|labels:/.test(text), false);
});
test("W8 the job count matches the runner bound booked per run", () => {
  const perRun = Object.keys(jobs(orch)).filter((id) => !["bootstrap", "preflight", "recover", "correct", "unlock"].includes(id)).length;
  assert.equal(perRun, 22);
  assert.match(readFileSync(fileURLToPath(new URL("../run.mjs", import.meta.url)), "utf8"), /JOBS_PER_RUN = 22, JOB_TIMEOUT_MIN = 10/);
});

test("W9 remote access stays in the job's state directory: no persisted or global credential, every remote call goes through it", () => {
  for (const text of [orch, mock]) {
    assert.equal(/persist-credentials: true|git config --global|credential\.helper|git remote set-url/.test(text), false);
    assert.equal((text.match(/uses: actions\/checkout@/g) ?? []).length, (text.match(/persist-credentials: false/g) ?? []).length);
  }
  assert.equal(/extraheader/.test(mock), false);
  for (const l of orch.split("\n").filter((x) => x.includes("extraheader"))) assert.match(l, /git -C "\$RUNNER_TEMP\/ledger" config http\.https:\/\/github\.com\/\.extraheader /);
  const run = readFileSync(fileURLToPath(new URL("../run.mjs", import.meta.url)), "utf8");
  const remoteCalls = run.split("\n").filter((l) => l.includes("git(") && l.includes("remote()") && !l.includes('"bundle"'));
  assert.equal(remoteCalls.length >= 6, true);
  for (const l of remoteCalls) assert.match(l, /git\((obj|dir|objects\(\)), \[/, l.trim());
});
test("W10 a dispatched mock run checks that its throw-away branches are really gone", () => {
  const fin = jobs(orch).finalize;
  assert.match(fin, /The throw-away branches must be gone\n\s+if: always\(\) && inputs\.mode == 'mock'/);
  assert.match(fin, /ls-remote "\$AEO_STATE_REMOTE" "refs\/heads\/\$AEO_LEDGER_BRANCH" "refs\/heads\/aeo\/\$AEO_KEY"\)"\n\s+if \[ -n "\$left" \]; then .*exit 1; fi/);
});

test("W11 correcting a booking and lifting a lock are separate dispatched actions behind the protected environment, without a model key", () => {
  const j = jobs(orch);
  for (const id of ["correct", "unlock"]) {
    assert.match(j[id], new RegExp(`if: inputs\\.action == '${id}'\\n`), id);
    assert.match(j[id], /environment: aeo-live\n/, id);
    assert.match(j[id], /AEO_MODE: real\n/, id);
    assert.equal(/secrets\.|API_KEY/.test(j[id]), false, id);
    assert.match(j[id], new RegExp(`run: node tools/aeo/run\\.mjs ${id}\\n?$`), id);
    assert.equal(/needs:/.test(j[id]), false, `${id} is never a step of a run`);
  }
  // The correction fetches the old run's logs as data, in a step of its own, before anything is priced.
  // No command-line tool and no text filter stands between the log and the code that reads it.
  assert.match(j.correct, /run: node tools\/aeo\/run\.mjs old-run-logs\n\s+- run: node tools\/aeo\/run\.mjs correct/);
  assert.equal(/gh api|gh run|\bsed\b|\bgrep\b|\bcurl\b|2>\/dev\/null|\|\| continue|AEO_USAGE_IN_OLD_RUN|AEO_OLD_RUN_STATUS/.test(j.correct), false);
  assert.match(j.correct, /AEO_READ_TOKEN: \$\{\{ github\.token \}\}\n\s+run: node tools\/aeo\/run\.mjs old-run-logs/, "the read token is given to the fetching step only");
  assert.equal((j.correct.match(/AEO_READ_TOKEN/g) ?? []).length, 1);
  assert.match(j.correct, /permissions:\n {6}contents: write\n {6}actions: read\n/);
  assert.equal(/AEO_READ_TOKEN|old-run-logs/.test(j.unlock), false);
  assert.equal(/run\.mjs unlock/.test(j.correct) || /run\.mjs correct/.test(j.unlock), false, "one job never does both");
  assert.match(orch, /options: \[run, bootstrap, preflight, recover, correct, unlock\]/);
});
