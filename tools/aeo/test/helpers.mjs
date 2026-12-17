import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../validate-patch.mjs";
import { Ledger, MemoryStore, emptyState } from "../ledger.mjs";
import * as publisher from "../publisher.mjs";
import { orderDigest } from "../orchestrator.mjs";

export const POLICY = { allow: ["docs/aeo/poc/**"], maxFiles: 5, maxBytes: 50000, allowDelete: false, automerge: false };
export const PO = "product-owner";

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Fresh throw-away repository; nothing here touches the real one. */
export function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "aeo-repo-"));
  git(dir, ["init", "-q", "-b", "main"]);
  mkdirSync(join(dir, "docs/aeo/poc"), { recursive: true });
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, "docs/aeo/poc/README.md"), "# PoC\n");
  writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: ci\n");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base"]);
  return { dir, baseSha: git(dir, ["rev-parse", "HEAD"]), git: (args) => git(dir, args) };
}

export function newFilePatch(path, lines) {
  const body = lines.map((l) => `+${l}`).join("\n");
  return `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

export function makeOrder(repo, over = {}) {
  return { id: "order-1", title: "Glossary", body: "Add a glossary.", acceptance: ["five terms"], baseSha: repo.baseSha, ...over };
}

export const DEV_USAGE = { input_tokens: 500000, output_tokens: 56000 }; // 1.716 USD on the dev model (1.56 plus the regional uplift)
export const REV_USAGE = { input_tokens: 200000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40000, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 240000 }; // 0.80 USD
export const devOut = (n) => ({ input_tokens: 0, output_tokens: n });
export const M = (usd) => (typeof usd === "number" ? Math.round(usd * 1e6) : usd);
/** Test convenience: limits given in USD become integer micro-USD. */
export const limits = (o = {}) => Object.fromEntries(Object.entries(o).map(([k, v]) => (k.endsWith("Usd") ? [k.replace(/Usd$/, "Micro"), M(v)] : [k, v])));

/**
 * Simulated agent adapters. `usage` stands for the provider's response metadata
 * (trusted transport); everything else is model output and therefore untrusted.
 */
export function simAgents({ patches, verdicts, devUsage = DEV_USAGE, revUsage = REV_USAGE, extra = {} }) {
  const calls = { develop: 0, review: 0 };
  return {
    calls,
    develop: async () => {
      const item = patches[Math.min(calls.develop++, patches.length - 1)];
      if (item instanceof Error) throw item;
      const patch = typeof item === "string" ? item : item.patch;
      return { patch, digest: item.digest ?? sha256(patch), usage: devUsage, ...extra };
    },
    review: async ({ headSha }) => {
      const v = verdicts[Math.min(calls.review++, verdicts.length - 1)];
      if (v instanceof Error) throw v;
      const verdict = typeof v === "string" ? { verdict: v, reviewedSha: headSha, findings: v === "REWORK" ? ["please extend"] : [] } : v;
      return { verdict, usage: revUsage };
    },
  };
}

/** What the authorising job would hand over: who started, and the approval record bound to the content. */
export function trustedFor(order, policy, over = {}) {
  return { actor: PO, trigger: "workflow_dispatch", approval: { by: PO, orderDigest: orderDigest(order, policy), revision: "r1" }, ...over };
}

export function setup({ stateOver = {}, killSwitch = () => true, config = {} } = {}) {
  const repo = tempRepo();
  const ledger = new Ledger(new MemoryStore(emptyState(limits(stateOver))));
  const cfg = {
    allowedStarters: [PO], killSwitch, maxMicro: { develop: M(4), review: M(1.5) },
    model: { develop: "claude-sonnet-5-5", review: "gpt-6.1-sol" }, mainProtected: false, ...config,
  };
  const verdicts = [];
  const repoApi = {
    publish: async ({ key, cycle, patch, files }) => publisher.publish({ workdir: repo.dir, baseSha: repo.baseSha, key, cycle, patch, files, expectHead: cycle > 0 ? publisher.headOf(repo.dir, key) : null }),
    publishVerdict: async (v) => { verdicts.push(v); },
    runChecks: async () => ({ green: true }),
    headOf: async (key) => publisher.headOf(repo.dir, key),
    baseHead: async () => publisher.baseHead(repo.dir),
  };
  return { repo, ledger, config: cfg, repoApi, verdicts };
}
