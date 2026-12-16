// AEO trusted patch validator. Pure text analysis: never executes, applies or
// evaluates anything from the patch. Agent output is data, not instructions.
// Usage (CLI): node tools/aeo/validate-patch.mjs <patch-file> <policy.json>

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

/** Paths no order may ever touch, whatever its allowlist says. */
export const ALWAYS_DENY = [
  ".github/", ".git/", "tools/aeo/", "scripts/",
  "node_modules/",
];
export const ALWAYS_DENY_FILES = [
  "package.json", "package-lock.json", "bun.lock", "bun.lockb", ".gitmodules",
  ".gitattributes", ".gitignore", ".npmrc", ".nvmrc", "AGENTS.md", "CODEOWNERS",
];
const ALLOWED_MODE = "100644";

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function matches(path, pattern) {
  if (pattern.endsWith("/**")) return path.startsWith(pattern.slice(0, -2));
  return path === pattern;
}

function pathProblems(path) {
  const out = [];
  if (path === "/dev/null") return out;
  if (!path) out.push("empty path");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) out.push("absolute path");
  if (path.split("/").some((s) => s === ".." || s === ".")) out.push("path traversal");
  if (path.includes("\\")) out.push("backslash in path");
  if (/[\u0000-\u001f\u007f]/.test(path)) out.push("control character in path");
  if (path !== path.trim()) out.push("leading or trailing whitespace in path");
  const lower = path.toLowerCase();
  if (ALWAYS_DENY.some((d) => lower.startsWith(d) || lower.includes("/" + d))) out.push("protected directory");
  if (ALWAYS_DENY_FILES.some((f) => lower === f.toLowerCase() || lower.endsWith("/" + f.toLowerCase()))) out.push("protected file");
  return out;
}

/**
 * @param {string} patch  unified diff in git format
 * @param {{allow:string[], maxFiles?:number, maxBytes?:number, allowDelete?:boolean}} policy
 * @returns {{ok:boolean, files:string[], violations:string[], digest:string}}
 */
export function validatePatch(patch, policy) {
  const violations = [];
  const files = new Set();
  const maxFiles = policy.maxFiles ?? 10;
  const maxBytes = policy.maxBytes ?? 200_000;
  const digest = sha256(patch ?? "");

  if (typeof patch !== "string" || patch.trim() === "") {
    return { ok: false, files: [], violations: ["empty patch"], digest };
  }
  if (!Array.isArray(policy.allow) || policy.allow.length === 0) {
    return { ok: false, files: [], violations: ["policy has no allowlist"], digest };
  }
  if (Buffer.byteLength(patch, "utf8") > maxBytes) violations.push(`patch larger than ${maxBytes} bytes`);
  if (patch.includes("\u0000")) violations.push("NUL byte in patch");

  const lines = patch.split("\n");
  let sawHeader = false;
  let inHunk = false;
  let current = null;
  let oldLeft = 0;
  let newLeft = 0;
  const check = (p, what) => {
    for (const problem of pathProblems(p)) violations.push(`${what} '${p}': ${problem}`);
    if (p !== "/dev/null") {
      if (!policy.allow.some((a) => matches(p, a))) violations.push(`${what} '${p}': outside allowlist`);
      files.add(p);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      sawHeader = true;
      if (inHunk) violations.push("diff header inside an unfinished hunk");
      inHunk = false;
      if (line.includes('"')) { violations.push("quoted path in diff header"); current = null; continue; }
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!m) { violations.push(`unparseable diff header: ${line.slice(0, 80)}`); current = null; continue; }
      current = { a: m[1], b: m[2] };
      if (m[1] !== m[2]) violations.push(`rename or copy in header '${m[1]}' -> '${m[2]}'`);
      check(m[1], "path");
      check(m[2], "path");
      continue;
    }
    if (!inHunk && line.startsWith("@@")) {
      // Hunk sizes are tracked so that content cannot hide a second file header.
      const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!h) { violations.push("unparseable hunk header"); continue; }
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      newLeft = h[2] === undefined ? 1 : Number(h[2]);
      inHunk = oldLeft + newLeft > 0;
      continue;
    }
    if (inHunk) { // hunk content is data and is never interpreted
      const c = line[0];
      if (c === " " || c === undefined) { oldLeft--; newLeft--; }
      else if (c === "-") oldLeft--;
      else if (c === "+") newLeft--;
      else if (c !== "\\") violations.push("malformed hunk line");
      if (oldLeft < 0 || newLeft < 0) violations.push("hunk longer than declared");
      if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
      continue;
    }
    if (!sawHeader) {
      if (line.trim() !== "") violations.push("content before first diff header");
      continue;
    }
    let m;
    if ((m = /^(new file mode|deleted file mode|old mode|new mode) (\d+)$/.exec(line))) {
      if (m[2] === "120000") violations.push("symlink (mode 120000)");
      else if (m[2] === "160000") violations.push("submodule (mode 160000)");
      else if (m[2] !== ALLOWED_MODE) violations.push(`file mode ${m[2]} not allowed`);
      if (m[1] === "deleted file mode" && !policy.allowDelete) violations.push("file deletion not allowed");
      if (m[1] === "old mode" || m[1] === "new mode") violations.push("file mode change not allowed");
    } else if ((m = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (\d+))?$/.exec(line))) {
      if (m[1] === "120000") violations.push("symlink (mode 120000)");
      else if (m[1] === "160000") violations.push("submodule (mode 160000)");
      else if (m[1] && m[1] !== ALLOWED_MODE) violations.push(`file mode ${m[1]} not allowed`);
    } else if (/^(rename|copy) (from|to) /.test(line) || /^(similarity|dissimilarity) index /.test(line)) {
      violations.push("rename or copy not allowed");
    } else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
      violations.push("binary content not allowed");
    } else if ((m = /^(---|\+\+\+) (.+)$/.exec(line))) {
      const raw = m[2].split("\t")[0];
      if (raw.includes('"')) { violations.push("quoted path in file header"); continue; }
      const p = raw === "/dev/null" ? raw : raw.replace(/^[ab]\//, "");
      check(p, "path");
      if (current && p !== "/dev/null" && p !== current.a && p !== current.b) {
        violations.push(`file header '${p}' does not match diff header`);
      }
      if (m[1] === "+++" && raw === "/dev/null" && !policy.allowDelete) violations.push("file deletion not allowed");
    } else if (line.startsWith("\\ No newline at end of file")) {
      // marker for the preceding hunk line
    } else if (line.trim() !== "") {
      violations.push(`unexpected line outside hunk: ${line.slice(0, 60)}`);
    }
  }
  if (!sawHeader) violations.push("no diff header found");
  if (files.size > maxFiles) violations.push(`more than ${maxFiles} files`);

  const unique = [...new Set(violations)];
  return { ok: unique.length === 0, files: [...files].sort(), violations: unique, digest };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [patchFile, policyFile] = process.argv.slice(2);
  if (!patchFile || !policyFile) {
    console.error("usage: validate-patch.mjs <patch-file> <policy.json>");
    process.exit(2);
  }
  const result = validatePatch(readFileSync(patchFile, "utf8"), JSON.parse(readFileSync(policyFile, "utf8")));
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
