# tools/aeo – orchestrator core for AEO (dry-run)

Status: AEO-05b. The development adapter has been called once; the review adapter never. A run needs an explicit dispatch, the kill switch on and, for real calls, mode `real`.
See the repository README and RUNBOOK.

| File | Role | Trust |
|---|---|---|
| `validate-patch.mjs` | checks an agent patch against a path policy; text analysis only | trusted |
| `publisher.mjs` | applies a validated patch to the `aeo/<key>` branch and reports what changed | trusted |
| `ledger.mjs` | cycle counter, order locks, cumulative budget with reservation; compare-and-swap writes | trusted |
| `pricing.mjs` | price table; cost from provider usage metadata only | trusted |
| `orchestrator.mjs` | state machine: authorise, develop, validate, publish, check, review, decide | trusted |
| `run.mjs` | steps of the workflow jobs | trusted |
| `agent.mjs` | the agent step and its proofs before any request | trusted |
| `gen-workflows.mjs` | generates `.github/workflows/aeo-orchestrator.yml` and `aeo-mock.yml` | trusted |
| `adapters/*.mjs` | one HTTP request per call, no tools, no retry | trusted |
| `intake.mjs` | reads one file from an agent job safely | trusted |
| `orders/*.json` | order manifests | trusted, changed only by reviewed PR |
| `instructions/*.md` | fixed instructions for the two agents | trusted |
| `policies/*.json` | path allowlists per order type | trusted, changed only by reviewed PR |
| `schemas/verdict.schema.json` | the only shape a review verdict may have | trusted |
| `test/` | simulated agents and a throw-away git repository | – |

Run: `node --test tools/aeo/test/*.test.mjs` (Node 22.12 or newer, no dependencies).

Rules for changing this folder: no dependencies, no shell strings, no `eval`, nothing from an agent used as a command or argument. An order can never modify this folder (`ALWAYS_DENY`).
