# Runbook

Steps that only the repository owner can take. Never put keys into issues, pull requests, files or chats.

## 1. Protection (once)

| Step | Where |
|---|---|
| Ruleset for `main`: changes only by pull request; block force pushes and deletion | Settings → Rules → Rulesets |
| Ruleset for `aeo-ledger`: block force pushes and deletion (normal pushes stay allowed) | Settings → Rules → Rulesets |
| Environment `aeo-live`: required reviewer, deployment branch `main` only | Settings → Environments |
| Default permission of the workflow token: read; workflows may not create or approve pull requests | Settings → Actions → General |
| Require approval for workflow runs from all outside contributors | Settings → Actions → General |

## 2. Variables (once)

Settings → Secrets and variables → Actions → Variables

| Name | Value |
|---|---|
| `AEO_ENABLED` | `false` |
| `AEO_ALLOWED_STARTERS` | login of the person allowed to start runs |
| `AEO_APPROVED_SHA` | full commit id on `main` that was independently reviewed |
| `AEO_RUNNER_BILLED` | `false` for a public repository; leave empty otherwise |
| `AEO_LEDGER_GENESIS` | do not create yet; the value comes from the bootstrap run |

## 3. Keys and provider settings (only after review)

| Step | Why |
|---|---|
| One API key per provider, used for nothing else | a clean record at the provider |
| Store both as **environment secrets** of `aeo-live`: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | never as repository secrets, never in issues, logs or chats |
| Small prepaid credit, automatic top-up switched off | check in each console whether the credit really stops requests; a dashboard is not a guaranteed hard total |
| OpenAI: a project without a non-default service tier and without regional processing | the adapter asks for `default` and stops on anything else; it cannot change the setting |
| Anthropic: a workspace without enforced data residency | a reported region other than `global` stops the run |
| Re-check prices and model ids against `PRICE_SOURCES` in `tools/aeo/pricing.mjs` | the table is a snapshot with a date |

## 4. Start (Actions → "AEO — orchestrator" → Run workflow, branch `main`)

| Input | Expected |
|---|---|
| set `AEO_ENABLED` to `true` | – |
| `action=bootstrap` | creates the ledger once and prints its genesis; store it as `AEO_LEDGER_GENESIS` |
| `action=run`, `mode=mock` | ends `aeo:approved` after one rework; uses a throw-away ledger |
| `action=preflight` | both models "available"; no model is called |
| `action=run`, `mode=real`, `order=poc-glossary` | a branch `aeo/<key>` with the result; the verdict is in the run summary |
| set `AEO_ENABLED` to `false` | – |

## 5. Stop

| Means | Effect | Limit |
|---|---|---|
| create the branch `aeo-stop` | live: checked before the token count, **again between count and model request**, before publishing and before the verdict | a model request that has already been sent runs to its end and is billed (120 s at most) |
| set `AEO_ENABLED` to `false` | from the next job on | a snapshot: a job that is running keeps the value it started with |
| decline the environment approval | the agent job gets no key | - |
| cancel the run, then `action=recover` with its run id | charges what was reserved and locks the old run out; no model is called | - |
| revoke the key at the provider | also stops requests already in flight | effect and delay are the provider's |

Delete `aeo-stop` to continue. Re-running single jobs is blocked by design; start a new run instead.

## 6. What a real run can cost

| Limit | Value |
|---|---|
| Total, once, across both providers | USD 50; USD 5 of it can never be reserved; warning at USD 40 |
| A real order | the first attempt and at most one rework (`REAL_MAX_REWORK` in `tools/aeo/run.mjs`; raising it is a code change and a new reviewed commit) |
| Reserved per model request | USD 4 (development), USD 1.50 (review); per order at most USD 11 |
| Input per request | 64,000 tokens by the provider's count; 256,000 bytes before anything is sent |
| Worst case per request at that input | USD 0.72 (development), USD 0.82 (review: every input token as a 12-hour cache write), regional uplift included |
| Preflight | `GET /v1/models/{id}`; no model call |
| Token count requests | booked as if billed, at both providers |

These are amounts in this repository's own ledger. They are built to be at or above the invoice, but
they are not the invoice and not a limit the provider enforces. After every real run, compare the
ledger with the usage and cost pages of both providers; if a provider shows more, set `AEO_ENABLED`
to `false` and find out why before anything else.

How far a request got is recorded with its reservation: `nothing-sent`, `count-sent`,
`count-possibly-sent`, `count-unknown-size`, `model-request-sent`, `model-request-possibly-sent`.
A count that failed is never booked as free.

## 7. After a lock

A lock means: a booking could not be trusted, or the spend is above the usable budget. Nothing is
repaired by hand. The ledger branch is never edited, rewritten or force-pushed, and no booking is
ever removed. A correction is one more entry; the earlier versions stay in the branch history.

| Step | What | Writes |
|---|---|---|
| 1 | Leave `AEO_ENABLED` at `false`. | - |
| 2 | Find the cause. The settling job says why a usage was not priced (`usage not priced: ...`); the usage itself is the `AEO_USAGE` value of that job (base64 of the provider's usage object). | - |
| 3 | Decide which case it is (table below). | - |
| 4 | If the code was wrong: fix it by pull request, have the exact commit reviewed, set `AEO_APPROVED_SHA` to it. | repository |
| 5 | Open the provider's usage and cost page for the day of the run and note what it shows for the request. | - |
| 6 | `action=correct`, `order`, `old_run_id`, `reservation`, `usage`, `counted`, `confirm` empty. The job fetches the job logs of the old run (step `old-run-logs`), checks in them that this usage and count belong to this reservation, prices them with the released code and prints the amount. | nothing |
| 7 | Compare the printed amount with step 5. It must not be below what the provider shows. | - |
| 8 | The same dispatch with `confirm` set to the printed amount. | one ledger version: an entry in `corrections`, `spentMicro` reduced by the difference |
| 9 | `action=unlock`, `confirm` empty: prints the lock, the spend and every booking at the maximum that has no correction. | nothing |
| 10 | The same dispatch with `confirm` set to the spent amount shown and a `note` saying what was checked. | one ledger version: the unlock, with the reason of the lifted lock |
| 11 | A new run is a new decision: `AEO_ENABLED`, approval of the environment, `action=run`. | - |

Both actions wait for the approval of the environment `aeo-live`, run only on the default branch at
the released commit, see no model key and call no model. Correcting does not unlock; unlocking does
not correct.

| Case | Correction | Unlock |
|---|---|---|
| The usage kept to the contract and only the code could not read it (a field it did not know yet) | yes, after the fix is reviewed | after the correction |
| Another tier, speed or region, a hosted tool, or a field whose meaning for the invoice is not documented | no: the amount is not known, the full booking stays | only after the provider setting is fixed and the invoice is checked |
| A cost above the reservation (`settled-overrun`) | no: the booking is already the real cost | after the cause is understood |
| The spend is above the usable budget | does not apply | refused: this lock is the budget |

A correction is possible once per reservation, only downwards, only for a model request whose usage
the provider reported, and only with the usage that the ended run itself logged.

How the old run's log is read. The step `old-run-logs` asks the GitHub API for the run, its jobs and
each job's log, with the job's own read token (`actions: read`); the token is sent to the API only,
never to the storage address the API redirects to. Every log is written unchanged to the job's
temporary directory with its size and SHA-256. The log is data: it is never printed to a terminal,
never passed through a command-line tool or a text filter, never executed. Only the lines in which
the runner lists a step's environment (`<timestamp>   AEO_RID: ...`, `AEO_USAGE`, `AEO_COUNTED`)
are read, each value must have its expected shape, and a line containing a control character is
ignored. All three must stand in the log of one job, each with a single value. The correction
checks the files against their SHA-256 again before reading them and records the job id and the
log's SHA-256 in the ledger entry.

| Message | Meaning | What to do |
|---|---|---|
| `could not fetch the logs of run N: run: HTTP 404 ...` | wrong `old_run_id`, or the run is not visible to this repository's token | check the run id |
| `... HTTP 401` / `HTTP 403 ...` | the token was not accepted or lacks `actions: read` | check the job's permissions in the workflow; do not replace the token by a personal one |
| `... log of job J: HTTP 410 ...` | GitHub has deleted the logs (retention) | no correction is possible from the log; the full booking stays |
| `... log of job J (storage HOST): ...` | the storage behind the redirect refused or did not answer | start the same dispatch again later |
| `no evidence: ...` | the fetching step did not run or failed, or a fetched file was changed | read the fetching step's message |
| `the logs of the ended run were fetched (N job log(s)), but none shows this usage and this count ...` | the logs are there; the values entered are not the ones the run reported. One line per job says what was found (`matches`, `differs`, `absent`, `ambiguous`) | compare `reservation`, `usage`, `counted` with the publish job's `AEO_RID`, `AEO_USAGE`, `AEO_COUNTED` |

A failed fetch and "not found in the log" are different messages on purpose; neither writes anything.

## The developer's patch

The developer agent's answer is stored as `change.patch`. Exactly one thing is done to it before it
is stored and before its digest is computed: if its last line does not end with a line feed, one is
added (`develop: the answer was normalised before it was stored: final line feed added` in the job
log). Nothing else is repaired, in no job: no trimming, no unwrapping of code fences, no line-end
conversion, no `git apply --recount`, no second request to the model. The stored file, the digest
and what is applied are the same bytes.

The publishing job validates the patch before git sees it. Syntax errors are named with their line:

| Message (`patch rejected: ...`) | Meaning |
|---|---|
| `line N: the last line does not end with a line feed ...` | an artefact that was not normalised (should not occur), or was changed |
| `line N: hunk is shorter than its header declares ...` | cut off, or wrong line counts in `@@ -a,b +c,d @@` |
| `line N: more lines than the hunk header at line M declares` / `content after the end of the hunk ...` | wrong line counts; git alone would drop the surplus lines silently |
| `line N: diff header without a hunk ...` | a file is named but nothing changes; often a cut-off answer |
| `line N: file header is incomplete ...`, `hunk before the file header ...` | `--- ` / `+++ ` lines missing or out of order |
| `line N: markdown code fence ...`, `content before first diff header` | the answer is not the patch alone |
| `line N: carriage return at the end of a header line ...` | Windows line ends |

A refused patch fails the order; the model call stays charged; the budget is not locked by it. A
new attempt is a new run and a new decision. One thing no check can see: an answer cut off inside
the last line of a file. That case is stopped earlier - an answer that ended at the output limit is
never stored as usable.
