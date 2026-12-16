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

## 3. Keys (only after review)

Create one API key per provider with prepaid credit and automatic top-up switched off. Store both as
**environment secrets** of `aeo-live`, not as repository secrets: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`.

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

| Means | Effect |
|---|---|
| create the branch `aeo-stop` | immediate: checked right before every model request, before publishing and before the verdict |
| set `AEO_ENABLED` to `false` | from the next job on |
| decline the environment approval | the agent job gets no key |
| cancel the run, then `action=recover` with its run id | charges what was reserved and locks the old run out; no model is called |
| revoke the key at the provider | also stops requests already in flight |

Delete `aeo-stop` to continue. Re-running single jobs is blocked by design; start a new run instead.
