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
| Worst case per request at that input | USD 0.72 (development), USD 0.42 (review), regional uplift included |
| Preflight | `GET /v1/models/{id}`; no model call |
| Token count requests | booked as if billed, at both providers |

These are amounts in this repository's own ledger. They are built to be at or above the invoice, but
they are not the invoice and not a limit the provider enforces. After every real run, compare the
ledger with the usage and cost pages of both providers; if a provider shows more, set `AEO_ENABLED`
to `false` and find out why before anything else.

How far a request got is recorded with its reservation: `nothing-sent`, `count-sent`,
`count-possibly-sent`, `count-unknown-size`, `model-request-sent`, `model-request-possibly-sent`.
A count that failed is never booked as free.
