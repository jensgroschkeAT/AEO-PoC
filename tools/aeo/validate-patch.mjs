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

/**
 * The one change ever made to an agent's patch: a missing final line feed is added.
 * A unified diff is a sequence of lines, each ended by LF; git refuses a patch whose last line is
 * not ended ("corrupt patch at line N"), although nothing of its content is missing. Models often
 * leave that last LF out. Nothing else is touched: no trimming, no line-end conversion, no removal
 * of surrounding text - anything else that is wrong stays wrong and is refused by validatePatch.
 * Empty and blank answers are returned as they are (and stay refused as "empty patch").
 * Must run before the patch is stored and before its digest is computed, so that the stored bytes,
 * the digest and what is applied are the same thing.
 * @returns {{text: string, changed: boolean}}
 */
export function normalizePatch(text) {
  if (typeof text !== "string" || text.trim() === "" || text.endsWith("\n")) return { text, changed: false };
  return { text: `${text}\n`, changed: true };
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
  const digest = sha256(typeof patch === "string" ? patch : "");

  if (typeof patch !== "string" || patch.trim() === "") {
    return { ok: false, files: [], violations: ["empty patch"], digest };
  }
  if (!Array.isArray(policy.allow) || policy.allow.length === 0) {
    return { ok: false, files: [], violations: ["policy has no allowlist"], digest };
  }
  if (Buffer.byteLength(patch, "utf8") > maxBytes) violations.push(`patch larger than ${maxBytes} bytes`);
  if (patch.includes("\u0000")) violations.push("NUL byte in patch");

  // Syntax of the unified diff. Every line, the last one included, ends with LF. A patch without the
  // final LF is what git calls "corrupt patch at line N" - said here in words, before git is asked.
  const endsWithLf = patch.endsWith("\n");
  if (!endsWithLf) violations.push(`line ${patch.split("\n").length}: the last line does not end with a line feed (missing final newline, or the patch is cut off)`);
  const lines = patch.split("\n");
  if (endsWithLf) lines.pop(); // what follows the final LF is not a line
  let sawHeader = false;
  let inHunk = false;
  let current = null;
  let oldLeft = 0;
  let newLeft = 0;
  let lineNo = 0;
  let hunkAt = 0;
  // Per file: which of "--- " and "+++ " were seen, and whether a hunk followed them.
  let fileHeader = { minus: false, plus: false, hunks: 0, at: 0 };
  const fileDone = () => {
    if (fileHeader.minus !== fileHeader.plus) violations.push(`line ${fileHeader.at}: file header is incomplete (one of '--- ' and '+++ ' is missing)`);
    if (fileHeader.hunks === 0) violations.push(`line ${fileHeader.at}: diff header without a hunk (nothing to apply for this file; cut off?)`);
  };
  const unfinished = () => `line ${hunkAt}: hunk is shorter than its header declares (${Math.max(oldLeft, 0)} old and ${Math.max(newLeft, 0)} new line(s) missing; cut off, or wrong line counts)`;
  const check = (p, what) => {
    for (const problem of pathProblems(p)) violations.push(`${what} '${p}': ${problem}`);
    if (p !== "/dev/null") {
      if (!policy.allow.some((a) => matches(p, a))) violations.push(`${what} '${p}': outside allowlist`);
      files.add(p);
    }
  };

  for (const line of lines) {
    lineNo++;
    if (line.startsWith("diff --git ")) {
      if (sawHeader) fileDone();
      fileHeader = { minus: false, plus: false, hunks: 0, at: lineNo };
      sawHeader = true;
      if (inHunk) { violations.push("diff header inside an unfinished hunk"); violations.push(unfinished()); }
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
      if (!h) { violations.push("unparseable hunk header"); violations.push(`line ${lineNo}: hunk header is not of the form '@@ -a,b +c,d @@'`); continue; }
      if (sawHeader && !(fileHeader.minus && fileHeader.plus)) violations.push(`line ${lineNo}: hunk before the file header ('--- ' and '+++ ' lines)`);
      fileHeader.hunks++;
      hunkAt = lineNo;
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
      else if (c !== "\\") { violations.push("malformed hunk line"); violations.push(`line ${lineNo}: a hunk line must begin with ' ', '+', '-' or '\\' (hunk at line ${hunkAt} is still open)`); }
      if (oldLeft < 0 || newLeft < 0) { violations.push("hunk longer than declared"); violations.push(`line ${lineNo}: more lines than the hunk header at line ${hunkAt} declares (wrong line counts)`); }
      if (oldLeft <= 0 && newLeft <= 0) inHunk = false;
      continue;
    }
    if (line.endsWith("\r")) violations.push(`line ${lineNo}: carriage return at the end of a header line (Windows line ends); every line must end with LF alone`);
    if (line.startsWith("```")) violations.push(`line ${lineNo}: markdown code fence; the answer must be the patch alone`);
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
      if (m[1] === "---") { if (fileHeader.minus) violations.push(`line ${lineNo}: second '--- ' line for one file`); fileHeader.minus = true; }
      else { if (fileHeader.plus) violations.push(`line ${lineNo}: second '+++ ' line for one file`); if (!fileHeader.minus) violations.push(`line ${lineNo}: '+++ ' line without a '--- ' line before it`); fileHeader.plus = true; }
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
      if (/^[ +-]/.test(line) && hunkAt > 0) violations.push(`line ${lineNo}: content after the end of the hunk at line ${hunkAt} (more lines than its header declares)`);
    }
  }
  if (inHunk) violations.push(unfinished());
  if (sawHeader) fileDone();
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
