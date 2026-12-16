// AEO trusted publisher. Applies an already validated patch to the agent
// branch of a working copy and reports what actually changed. No model, no
// shell: git is called with an argument array and the patch is passed as a
// file. Nothing from the patch is ever used as a command or an argument.

import { execFileSync } from "node:child_process";
import { writeFileSync, lstatSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (cwd, args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.symlinks=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const branchFor = (key) => `aeo/${key}`;

/**
 * @param {string|null} o.expectHead  for a rework: the commit the last review was bound to. The branch
 *                                    must be exactly there, so a patch is never applied to anything else.
 */
export function publish({ workdir, baseSha, key, cycle, patch, files, expectHead = null }) {
  const branch = branchFor(key);
  if (!/^[0-9a-f]{16}$/.test(key)) throw new Error("invalid key");
  const exists = git(workdir, ["branch", "--list", branch]) !== "";
  if (expectHead ? !exists : exists) throw new Error(expectHead ? "agent branch is missing for a rework" : "agent branch already exists for a first cycle");
  git(workdir, exists ? ["checkout", "-q", branch] : ["checkout", "-q", "-b", branch, baseSha]);
  const before = git(workdir, ["rev-parse", "HEAD"]);
  if (expectHead && before !== expectHead) throw new Error("agent branch is not at the last reviewed commit");
  const patchFile = join(mkdtempSync(join(tmpdir(), "aeo-patch-")), "change.patch");
  writeFileSync(patchFile, patch);
  try {
    git(workdir, ["apply", "--check", "--index", patchFile]);
    git(workdir, ["apply", "--index", "--whitespace=nowarn", patchFile]);
  } catch (e) {
    git(workdir, ["reset", "-q", "--hard", before]);
    throw new Error(`patch does not apply: ${String(e.stderr ?? e.message).split("\n")[0]}`);
  }

  const staged = git(workdir, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean).sort();
  const modes = git(workdir, ["diff", "--cached", "--raw"]).split("\n").filter(Boolean);
  const badMode = modes.some((l) => l.split(" ")[1] !== "100644"); // new mode must be a regular file
  const symlink = staged.some((f) => { try { return lstatSync(join(workdir, f)).isSymbolicLink(); } catch { return true; } });
  const expected = [...files].sort();
  if (badMode || symlink || JSON.stringify(staged) !== JSON.stringify(expected)) {
    git(workdir, ["reset", "-q", "--hard", before]);
    throw new Error("applied result differs from validated patch");
  }

  git(workdir, ["-c", "user.name=aeo-publisher", "-c", "user.email=aeo-publisher@users.noreply.github.com",
    "commit", "-q", "-m", `aeo: order ${key} cycle ${cycle}`]);
  const headSha = git(workdir, ["rev-parse", "HEAD"]);
  // Everything this branch changes against the base, not only the last patch.
  const cumulative = git(workdir, ["diff", "--name-status", "--no-renames", baseSha, headSha]).split("\n").filter(Boolean).map((l) => l.split("\t"));
  return { headSha, changedFiles: staged, branch, cumulative: cumulative.map(([status, path]) => ({ status, path })) };
}

/**
 * One line of a failed git call for logs and the ledger: git's own message, with anything that could be
 * a credential removed (URL user info, authorization headers, token-shaped and long opaque strings).
 */
export function gitDiagnostic(e, max = 300) {
  const raw = String(e?.stderr || "").trim() || String(e?.message ?? e);
  const line = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" | ");
  const clean = line
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi, "$1***@")
    .replace(/(authorization\s*[:=]\s*)(?:(?:basic|bearer|token)\s+)?\S+/gi, "$1***")
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "***")
    .replace(/(?<![A-Za-z0-9+\/_=-])(?![0-9a-f]{40}(?![A-Za-z0-9+\/_=-]))(?![0-9a-f]{64}(?![A-Za-z0-9+\/_=-]))[A-Za-z0-9+\/_-]{32,}={0,2}/g, "***");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export const headOf = (workdir, key) => git(workdir, ["rev-parse", branchFor(key)]);
export const baseHead = (workdir, base = "main") => git(workdir, ["rev-parse", base]);
