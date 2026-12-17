// Generates the two AEO workflow files. They are long and repetitive (four
// unrolled cycles), so they are generated and a test keeps them in sync.
//   node tools/aeo/gen-workflows.mjs          -> writes .github/workflows/aeo-*.yml
//   import { render } from "./gen-workflows.mjs" -> { "aeo-orchestrator.yml": "...", "aeo-mock.yml": "..." }

import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const UPLOAD = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2";
const DOWNLOAD = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2";
const CYCLES = 4;
const x = (s) => "${{ " + s + " }}";
const ind = (text, n) => text.split("\n").map((l) => (l ? " ".repeat(n) + l : l)).join("\n");

const setup = `- uses: ${CHECKOUT}
  with:
    persist-credentials: false
- uses: ${NODE}
  with:
    node-version: "24"`;

function file(mock) {
  const REAL = "inputs.mode == 'real'";
  // --- state access -------------------------------------------------------------
  // Dispatch: the repository itself, with the job's own token kept in a temporary git directory.
  // Pull-request mock: a bare repository on the runner that travels between jobs as one bundle.
  const stateRemote = `- name: State access for this job
  env:
    GH_TOKEN: ${x("github.token")}
  run: |
    mkdir -p "$RUNNER_TEMP/ledger" && git -C "$RUNNER_TEMP/ledger" init -q --bare
    git -C "$RUNNER_TEMP/ledger" config http.https://github.com/.extraheader "AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
    echo "AEO_LEDGER_DIR=$RUNNER_TEMP/ledger" >> "$GITHUB_ENV"
    echo "AEO_STATE_REMOTE=https://github.com/${x("github.repository")}.git" >> "$GITHUB_ENV"`;
  const stateIn = (from) => (from === null
    ? `- name: Fresh state repository (mock)
  run: |
    git init -q --bare "$RUNNER_TEMP/state.git"
    git -C "$RUNNER_TEMP/state.git" config receive.shallowUpdate true
    echo "AEO_STATE_REMOTE=$RUNNER_TEMP/state.git" >> "$GITHUB_ENV"`
    : `- uses: ${DOWNLOAD}
  with:
    name: aeo-state-${from}
    path: ${x("runner.temp")}/aeo-state-in
- name: Restore state repository (mock)
  env:
    AEO_IN: ${x("runner.temp")}/aeo-state-in
  run: |
    echo "AEO_STATE_REMOTE=$RUNNER_TEMP/state.git" >> "$GITHUB_ENV"
    AEO_STATE_REMOTE="$RUNNER_TEMP/state.git" node tools/aeo/run.mjs state-in`);
  const stateOut = (id) => `- run: node tools/aeo/run.mjs state-out
- uses: ${UPLOAD}
  with:
    name: aeo-state-${id}
    path: ${x("runner.temp")}/aeo-work/state
    retention-days: 1
    if-no-files-found: error`;
  const state = (from) => (mock ? stateIn(from) : stateRemote);
  const save = (id) => (mock ? "\n" + stateOut(id) : "");

  // --- environment of every job (no runner context here) ----------------------
  const baseEnv = (extra = "") => `env:
  AEO_MODE: ${mock ? "mock" : x("inputs.mode")}
  AEO_ORDER: ${mock ? "poc-glossary" : x("inputs.order")}
  AEO_SCENARIO: rework
  # Read when this job starts, not copied from an earlier job.
  AEO_ENABLED: ${mock ? '"true"' : x("vars.AEO_ENABLED")}
  AEO_ALLOWED_STARTERS: ${mock ? x("github.repository_owner") : x("vars.AEO_ALLOWED_STARTERS")}
  AEO_RUNNER_BILLED: ${mock ? '"false"' : x("vars.AEO_RUNNER_BILLED")}
  AEO_DEFAULT_BRANCH: ${x("github.event.repository.default_branch")}
  AEO_APPROVED_SHA: ${mock ? '""' : x("vars.AEO_APPROVED_SHA")}${extra}`;
  const runEnv = `
  AEO_KEY: ${x("needs.authorize.outputs.key")}
  AEO_FENCE: ${x("needs.authorize.outputs.fence")}
  AEO_LEDGER_BRANCH: ${x("needs.authorize.outputs.ledger_branch")}
  AEO_LEDGER_GENESIS: ${x("needs.authorize.outputs.genesis")}`;
  const perms = (write) => `permissions:\n  contents: ${write && !mock ? "write" : "read"}`;
  const head = (id, title, needs, cond, write, extraEnv, liveEnv = false) => `${id}:
  name: "${title}"${needs ? `\n  needs: ${needs}` : ""}${cond ? `\n  if: ${cond}` : ""}
  runs-on: ubuntu-latest
  timeout-minutes: 10${liveEnv && !mock ? `\n  environment: ${x(`${REAL} && 'aeo-live' || ''`)}` : ""}
${ind(perms(write), 2)}
${ind(baseEnv(extraEnv), 2)}`;
  const agentIn = (gate) => `
    AEO_RID: ${x(`needs.${gate}.outputs.rid`)}
    AEO_CYCLE: ${x(`needs.${gate}.outputs.cycle`)}
    AEO_GRANT: ${x(`needs.${gate}.outputs.grant`)}`;
  const agentOut = (a, gate) => `
    AEO_RID: ${x(`needs.${gate}.outputs.rid`)}
    AEO_SENT: ${x(`needs.${a}.outputs.sent`)}
    AEO_NOSEND: ${x(`needs.${a}.outputs.nosend`)}
    AEO_OK: ${x(`needs.${a}.outputs.ok`)}
    AEO_USAGE: ${x(`needs.${a}.outputs.usage`)}
    AEO_COUNTED: ${x(`needs.${a}.outputs.counted`)}
    AEO_DIGEST: ${x(`needs.${a}.outputs.digest`)}
    AEO_ERROR: ${x(`needs.${a}.outputs.error`)}
    AEO_IN: ${x("runner.temp")}/aeo-in`;
  const agentOutputs = `outputs:
  sent: ${x("steps.s.outputs.sent")}
  nosend: ${x("steps.s.outputs.nosend")}
  ok: ${x("steps.s.outputs.ok")}
  usage: ${x("steps.s.outputs.usage")}
  counted: ${x("steps.s.outputs.counted")}
  digest: ${x("steps.s.outputs.digest")}
  error: ${x("steps.s.outputs.error")}`;
  const tree = (shaExpr) => (mock ? "" : `
- name: Read-only copy of the last published commit (real mode)
  if: ${REAL} && ${shaExpr} != ''
  uses: ${CHECKOUT}
  with:
    ref: ${x(shaExpr)}
    path: agent-tree
    persist-credentials: false`);
  const treeEnv = (shaExpr) => (mock ? "" : `
    AEO_AGENT_TREE: ${x("github.workspace")}/agent-tree
    AEO_AGENT_TREE_SHA: ${x(shaExpr)}`);

  const jobs = [];
  // --- authorize ----------------------------------------------------------------
  const realLedger = "(inputs.mode == 'real')";
  jobs.push(`${head("authorize", "authorize (identity, stop signals, order, ledger)", null, mock ? null : "inputs.action == 'run'", true, mock ? `
  AEO_LEDGER_BRANCH: aeo-ledger
  AEO_MOCK_BOOTSTRAP: "true"` : `
  # Only real runs touch the real ledger. A dispatched mock run gets a throw-away ledger branch.
  AEO_LEDGER_BRANCH: ${x(`${realLedger} && 'aeo-ledger' || format('aeo-mock-ledger/{0}', github.run_id)`)}
  AEO_LEDGER_GENESIS: ${x(`${realLedger} && vars.AEO_LEDGER_GENESIS || ''`)}
  AEO_MOCK_BOOTSTRAP: ${x(`${realLedger} && 'false' || 'true'`)}`)}
  outputs:
    next: ${x("steps.s.outputs.next")}
    key: ${x("steps.s.outputs.key")}
    fence: ${x("steps.s.outputs.fence")}
    genesis: ${x("steps.s.outputs.genesis")}
    ledger_branch: ${x("env.AEO_LEDGER_BRANCH")}
  steps:
${ind(setup, 4)}
${ind(state(null), 4)}
    - id: s
      run: node tools/aeo/run.mjs authorize${ind(save("authorize"), 4)}`);

  // --- cycles -------------------------------------------------------------------
  let prevState = "authorize";
  for (let n = 0; n < CYCLES; n++) {
    const c = `c${n}`, prev = `c${n - 1}_verdict`;
    const gate = `${c}_gate`, dev = `${c}_develop`, pub = `${c}_publish`, rev = `${c}_review`, ver = `${c}_verdict`;
    jobs.push(`${head(gate, `cycle ${n} · gate (reserve development call)`, n === 0 ? "authorize" : `[authorize, ${prev}]`, n === 0 ? "needs.authorize.outputs.next == 'RUN'" : `needs.${prev}.outputs.next == 'REWORK'`, true, runEnv)}
  outputs:
    rid: ${x("steps.s.outputs.rid")}
    cycle: ${x("steps.s.outputs.cycle")}
    grant: ${x("steps.s.outputs.grant")}
    head_sha: ${x("steps.s.outputs.head_sha")}
  steps:
${ind(setup, 4)}
${ind(state(prevState), 4)}
    - id: s
      run: node tools/aeo/run.mjs gate develop${ind(save(gate), 4)}`);

    jobs.push(`${head(dev, `cycle ${n} · develop (agent, read-only)`, `[authorize, ${gate}]`, null, false, runEnv, true)}
${ind(agentOutputs, 2)}
  steps:
${ind(setup, 4)}
${ind(state(gate), 4)}${ind(tree(`needs.${gate}.outputs.head_sha`), 4)}
    - id: s
      env:${agentIn(gate).replace(/\n {4}/g, "\n        ")}${treeEnv(`needs.${gate}.outputs.head_sha`).replace(/\n {4}/g, "\n        ")}${mock ? "" : `
        ANTHROPIC_API_KEY: ${x(`${REAL} && secrets.ANTHROPIC_API_KEY || ''`)}`}
      run: node tools/aeo/run.mjs agent develop
    - uses: ${UPLOAD}
      with:
        name: aeo-patch-${n}
        path: ${x("runner.temp")}/aeo-work/out/change.patch
        retention-days: 1
        if-no-files-found: error`);

    jobs.push(`${head(pub, `cycle ${n} · publish (settle, validate, apply, reserve review)`, `[authorize, ${gate}, ${dev}]`, null, true, runEnv)}
  outputs:
    head_sha: ${x("steps.p.outputs.head_sha")}
    rid: ${x("steps.g.outputs.rid")}
    cycle: ${x("steps.g.outputs.cycle")}
    grant: ${x("steps.g.outputs.grant")}
  steps:
${ind(setup, 4)}
${ind(state(gate), 4)}
    - uses: ${DOWNLOAD}
      with:
        name: aeo-patch-${n}
        path: ${x("runner.temp")}/aeo-in
    - id: p
      env:${agentOut(dev, gate).replace(/\n {4}/g, "\n        ")}
      run: node tools/aeo/run.mjs publish
    - id: g
      run: node tools/aeo/run.mjs gate review${ind(save(pub), 4)}`);

    jobs.push(`${head(rev, `cycle ${n} · review (agent, read-only)`, `[authorize, ${pub}]`, null, false, runEnv, true)}
${ind(agentOutputs, 2)}
  steps:
${ind(setup, 4)}
${ind(state(pub), 4)}${ind(tree(`needs.${pub}.outputs.head_sha`), 4)}
    - id: s
      env:${agentIn(pub).replace(/\n {4}/g, "\n        ")}${treeEnv(`needs.${pub}.outputs.head_sha`).replace(/\n {4}/g, "\n        ")}${mock ? "" : `
        OPENAI_API_KEY: ${x(`${REAL} && secrets.OPENAI_API_KEY || ''`)}`}
      run: node tools/aeo/run.mjs agent review
    - uses: ${UPLOAD}
      with:
        name: aeo-verdict-${n}
        path: ${x("runner.temp")}/aeo-work/out/verdict.json
        retention-days: 1
        if-no-files-found: error`);

    jobs.push(`${head(ver, `cycle ${n} · verdict (settle, check, publish, decide)`, `[authorize, ${pub}, ${rev}]`, null, true, runEnv)}
  outputs:
    next: ${x("steps.s.outputs.next")}
  steps:
${ind(setup, 4)}
${ind(state(pub), 4)}
    - uses: ${DOWNLOAD}
      with:
        name: aeo-verdict-${n}
        path: ${x("runner.temp")}/aeo-in
    - id: s
      env:${agentOut(rev, pub).replace(/\n {4}/g, "\n        ")}
      run: node tools/aeo/run.mjs verdict${ind(save(ver), 4)}`);
    prevState = ver;
  }

  // --- finalize -----------------------------------------------------------------
  const verdicts = Array.from({ length: CYCLES }, (_, i) => `c${i}_verdict`);
  const last = verdicts.slice().reverse().map((v) => `needs.${v}.outputs.next != '' && '${v}'`).join(" || ") + " || 'authorize'";
  jobs.push(`${head("finalize", "finalize (summary, clean up)", `[authorize, ${verdicts.join(", ")}]`, "always() && needs.authorize.outputs.key != ''", true, runEnv)}
  steps:
${ind(setup, 4)}
${mock ? ind(`- uses: ${DOWNLOAD}
  with:
    name: aeo-state-${x(last)}
    path: ${x("runner.temp")}/aeo-state-in
- name: Restore state repository (mock)
  env:
    AEO_IN: ${x("runner.temp")}/aeo-state-in
  run: |
    echo "AEO_STATE_REMOTE=$RUNNER_TEMP/state.git" >> "$GITHUB_ENV"
    AEO_STATE_REMOTE="$RUNNER_TEMP/state.git" node tools/aeo/run.mjs state-in`, 4) : ind(stateRemote, 4)}
    - id: s
      run: node tools/aeo/run.mjs finalize
${mock ? `    - name: The mock run must end approved after exactly one rework
      env:
        STATE: ${x("steps.s.outputs.state")}
        C0: ${x("needs.c0_verdict.outputs.next")}
        C1: ${x("needs.c1_verdict.outputs.next")}
      run: test "$STATE" = "aeo:approved" && test "$C0" = "REWORK" && test "$C1" = "APPROVED"` : `    - name: Delete the throw-away branches of a dispatched mock run
      if: always() && inputs.mode == 'mock'
      run: |
        git -C "$AEO_LEDGER_DIR" push -q "$AEO_STATE_REMOTE" ":refs/heads/$AEO_LEDGER_BRANCH" || true
        git -C "$AEO_LEDGER_DIR" push -q "$AEO_STATE_REMOTE" ":refs/heads/aeo/$AEO_KEY" || true
    - name: The throw-away branches must be gone
      if: always() && inputs.mode == 'mock'
      run: |
        left="$(git -C "$AEO_LEDGER_DIR" ls-remote "$AEO_STATE_REMOTE" "refs/heads/$AEO_LEDGER_BRANCH" "refs/heads/aeo/$AEO_KEY")"
        if [ -n "$left" ]; then echo "left behind:"; echo "$left" | cut -f2; exit 1; fi`}`);

  // --- one-time and maintenance actions (dispatch only) -------------------------
  if (!mock) {
    jobs.push(`${head("bootstrap", "bootstrap (create the ledger once)", null, "inputs.action == 'bootstrap'", true, `
  AEO_MODE: real
  AEO_LEDGER_BRANCH: aeo-ledger
  AEO_LEDGER_GENESIS_RECORDED: ${x("vars.AEO_LEDGER_GENESIS")}`).replace(`    AEO_MODE: ${x("inputs.mode")}\n`, "")}
  steps:
${ind(setup, 4)}
${ind(stateRemote, 4)}
    - run: node tools/aeo/run.mjs bootstrap`);
    jobs.push(`${head("preflight", "preflight (model availability, no model call)", null, "inputs.action == 'preflight'", false, `
  AEO_MODE: real`, false).replace(`    AEO_MODE: ${x("inputs.mode")}\n`, "").replace("  timeout-minutes: 10\n", "  timeout-minutes: 10\n  environment: aeo-live\n")}
  steps:
${ind(setup, 4)}
    - env:
        ANTHROPIC_API_KEY: ${x("secrets.ANTHROPIC_API_KEY")}
        OPENAI_API_KEY: ${x("secrets.OPENAI_API_KEY")}
      run: node tools/aeo/run.mjs models`);
    jobs.push(`${head("recover", "recover (charge and fence an ended run; no model call)", null, "inputs.action == 'recover'", true, `
  AEO_MODE: real
  AEO_LEDGER_BRANCH: aeo-ledger
  AEO_LEDGER_GENESIS: ${x("vars.AEO_LEDGER_GENESIS")}
  AEO_OLD_RUN_ID: ${x("inputs.old_run_id")}`).replace(`    AEO_MODE: ${x("inputs.mode")}\n`, "").replace("permissions:\n    contents: write", "permissions:\n    contents: write\n    actions: read")}
  steps:
${ind(setup, 4)}
${ind(stateRemote, 4)}
    - name: The old run must have ended
      env:
        GH_TOKEN: ${x("github.token")}
      run: |
        case "$AEO_OLD_RUN_ID" in ''|*[!0-9]*) echo "old_run_id must be a number"; exit 1;; esac
        echo "AEO_OLD_RUN_STATUS=$(gh api "repos/${x("github.repository")}/actions/runs/$AEO_OLD_RUN_ID" --jq .status)" >> "$GITHUB_ENV"
    - run: node tools/aeo/run.mjs recover`);
    // Both maintenance jobs below wait for the approval of the protected environment. They reference no secret.
    const oldRunEnded = `    - name: The old run must have ended
      env:
        GH_TOKEN: ${x("github.token")}
      run: |
        case "$AEO_OLD_RUN_ID" in ''|*[!0-9]*) echo "old_run_id must be a number"; exit 1;; esac
        echo "AEO_OLD_RUN_STATUS=$(gh api "repos/${x("github.repository")}/actions/runs/$AEO_OLD_RUN_ID" --jq .status)" >> "$GITHUB_ENV"`;
    const maintenance = (job) => job.replace(`    AEO_MODE: ${x("inputs.mode")}\n`, "").replace("  timeout-minutes: 10\n", "  timeout-minutes: 10\n  environment: aeo-live\n");
    jobs.push(`${maintenance(head("correct", "correct (re-price one booking made at the maximum; no model call, no unlock)", null, "inputs.action == 'correct'", true, `
  AEO_MODE: real
  AEO_LEDGER_BRANCH: aeo-ledger
  AEO_LEDGER_GENESIS: ${x("vars.AEO_LEDGER_GENESIS")}
  AEO_OLD_RUN_ID: ${x("inputs.old_run_id")}
  AEO_RID: ${x("inputs.reservation")}
  AEO_USAGE: ${x("inputs.usage")}
  AEO_COUNTED: ${x("inputs.counted")}
  AEO_CONFIRM: ${x("inputs.confirm")}`)).replace("permissions:\n    contents: write", "permissions:\n    contents: write\n    actions: read")}
  steps:
${ind(setup, 4)}
${ind(stateRemote, 4)}
${oldRunEnded}
    - name: The usage must be the one the old run reported for this reservation
      env:
        GH_TOKEN: ${x("github.token")}
      run: |
        case "$AEO_USAGE" in ''|*[!A-Za-z0-9+/=]*) echo "usage must be the base64 value of the old run"; exit 1;; esac
        case "$AEO_COUNTED" in ''|*[!0-9]*) echo "counted must be a number"; exit 1;; esac
        found=false
        for job in $(gh api "repos/${x("github.repository")}/actions/runs/$AEO_OLD_RUN_ID/jobs?per_page=100" --jq '.jobs[] | select(.conclusion != "skipped") | .id'); do
          gh api "repos/${x("github.repository")}/actions/jobs/$job/logs" > "$RUNNER_TEMP/old-job.log" 2>/dev/null || continue
          one() { sed -n "s/^.* $1: \\\\([A-Za-z0-9+\\/=:-]*\\\\)[[:space:]]*\$/\\\\1/p" "$RUNNER_TEMP/old-job.log" | sort -u; }
          if [ "$(one AEO_RID)" = "$AEO_RID" ] && [ "$(one AEO_USAGE)" = "$AEO_USAGE" ] && [ "$(one AEO_COUNTED)" = "$AEO_COUNTED" ]; then found=true; fi
        done
        rm -f "$RUNNER_TEMP/old-job.log"
        echo "AEO_USAGE_IN_OLD_RUN=$found" >> "$GITHUB_ENV"
    - run: node tools/aeo/run.mjs correct`);
    jobs.push(`${maintenance(head("unlock", "unlock (lift a budget lock; no model call)", null, "inputs.action == 'unlock'", true, `
  AEO_MODE: real
  AEO_LEDGER_BRANCH: aeo-ledger
  AEO_LEDGER_GENESIS: ${x("vars.AEO_LEDGER_GENESIS")}
  AEO_CONFIRM: ${x("inputs.confirm")}
  AEO_NOTE: ${x("inputs.note")}`))}
  steps:
${ind(setup, 4)}
${ind(stateRemote, 4)}
    - run: node tools/aeo/run.mjs unlock`);
  }

  const header = mock ? `# GENERATED by tools/aeo/gen-workflows.mjs. Do not edit by hand.
name: AEO — mock run (pull requests; no models, no secrets, read-only)

# The orchestrator's job structure with simulated models. Every job has a
# read-only token, no secret is referenced anywhere in this file, and nothing
# is written to the repository: the state repository lives on the runner and
# travels between jobs as one git bundle. This file cannot be dispatched.
on:
  pull_request:
    paths:
      - "tools/aeo/**"
      - ".github/workflows/aeo-mock.yml"

permissions: {}

concurrency:
  group: aeo-mock-${x("github.ref")}
  cancel-in-progress: true
` : `# GENERATED by tools/aeo/gen-workflows.mjs. Do not edit by hand.
name: AEO — orchestrator

# Started only by workflow_dispatch. One order, at most three rework cycles,
# never a merge. Real model calls need: mode "real", the default branch, the
# commit released by QA (variable AEO_APPROVED_SHA), the kill switch on, no
# stop branch, and approval of the environment "aeo-live" that holds the keys.
# Pull requests, comments, labels, pushes and schedules cannot start this file.
on:
  workflow_dispatch:
    inputs:
      action:
        description: "run = execute an order · bootstrap = create the ledger once · preflight = check model availability · recover = settle an ended run · correct = re-price one booking of an ended run · unlock = lift a budget lock"
        type: choice
        options: [run, bootstrap, preflight, recover, correct, unlock]
        default: run
      order:
        description: "Order id (file tools/aeo/orders/<id>.json)"
        type: string
        default: poc-glossary
      mode:
        description: "mock = no model calls · real = paid model calls"
        type: choice
        options: [mock, real]
        default: mock
      old_run_id:
        description: "Only for recover and correct: id of the run that ended"
        type: string
        default: ""
      reservation:
        description: "Only for correct: id of the reservation, as the ledger names it"
        type: string
        default: ""
      usage:
        description: "Only for correct: the usage the ended run reported (its AEO_USAGE value, base64)"
        type: string
        default: ""
      counted:
        description: "Only for correct: the token count the ended run reported (its AEO_COUNTED value)"
        type: string
        default: ""
      confirm:
        description: "Only for correct and unlock: empty = show only, write nothing · the amount shown = write"
        type: string
        default: ""
      note:
        description: "Only for unlock: what was checked, and against what"
        type: string
        default: ""

permissions: {}

# One orchestrator run at a time for the whole repository.
concurrency:
  group: aeo-orchestrator
  cancel-in-progress: false
`;
  return `${header}\njobs:\n${jobs.map((j) => ind(j, 2)).join("\n\n")}\n`;
}

export function render() {
  return { "aeo-orchestrator.yml": file(false), "aeo-mock.yml": file(true) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));
  for (const [name, text] of Object.entries(render())) { writeFileSync(join(dir, name), text); console.log(`wrote ${name}`); }
}
