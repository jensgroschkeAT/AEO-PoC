// AEO-05d - the patch contract. The first real developer answer was a correct patch whose last
// line had no line feed (761 bytes, 11 line feeds). The validator let it through, git refused it:
// "corrupt patch at line 12". These tests fix the two halves of the correction: the one
// normalisation (a missing final line feed is added, nothing else) and a validator that names
// syntax errors of a unified diff before git is asked. git is used here only to compare verdicts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizePatch, validatePatch, sha256 } from "../validate-patch.mjs";
import { publish } from "../publisher.mjs";
import { POLICY, newFilePatch, tempRepo } from "./helpers.mjs";

const GLOSSARY = "docs/aeo/poc/GLOSSARY.md";
/** `git apply --check` on a fresh repository: { ok, message }. Never --recount, never any repair option. */
function gitCheck(patch, repo = tempRepo()) {
  const file = join(mkdtempSync(join(tmpdir(), "aeo-pc-")), "p.patch");
  writeFileSync(file, patch);
  const r = spawnSync("git", ["apply", "--check", "--index", file], { cwd: repo.dir, encoding: "utf8" });
  return { ok: r.status === 0, message: r.stderr.trim().split("\n")[0].replace(file, "<patch>") };
}
const violations = (patch, policy = POLICY) => validatePatch(patch, policy).violations;
const has = (patch, re) => assert.ok(violations(patch).some((v) => re.test(v)), `expected ${re} in ${JSON.stringify(violations(patch))}`);

/**
 * The developer answer of the first real run, rebuilt in its reported shape: one new file, 12 lines,
 * 761 bytes, 11 line feeds, no final one. The original bytes are not part of this repository; the
 * text of the lines is a stand-in, the structure is the reported one.
 */
const ORIGINAL = (() => {
  const head = `diff --git a/${GLOSSARY} b/${GLOSSARY}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${GLOSSARY}\n@@ -0,0 +1,6 @@\n`;
  const body = ["# Glossary", "", "- **Order**: one task for the agents, described in a manifest with a goal and acceptance criteria.", "- **Policy**: the paths an order may touch and the limits that hold for its patch.",
    "- **Ledger**: the central record of every reservation and every booking of the budget.", "- **Verdict**: the reviewer's decision on the published commit:"];
  const text = head + body.map((l) => `+${l}`).join("\n");
  return text + " approve, rework or reject; nothing else counts.".padEnd(761 - Buffer.byteLength(text), ".");
})();

test("P1 the original error: 761 bytes, 11 line feeds, no final one - git calls it corrupt at line 12, one added line feed makes it apply", () => {
  assert.deepEqual([Buffer.byteLength(ORIGINAL), ORIGINAL.split("\n").length - 1, ORIGINAL.endsWith("\n")], [761, 11, false]);
  // git's wording differs by version: "corrupt patch at line 12" (2.43) or "corrupt patch at <file>:12" (2.56, as in the real run).
  const refusal = gitCheck(ORIGINAL);
  assert.equal(refusal.ok, false);
  assert.match(refusal.message, /^error: corrupt patch at (line |<patch>:)12$/);
  // Before: the validator had no objection, so the error surfaced only in git. Now it says what is wrong, and where.
  const before = validatePatch(ORIGINAL, POLICY);
  assert.equal(before.ok, false);
  assert.deepEqual(before.violations, ["line 12: the last line does not end with a line feed (missing final newline, or the patch is cut off)"]);
  const { text, changed } = normalizePatch(ORIGINAL);
  assert.equal(changed, true);
  assert.equal(text, `${ORIGINAL}\n`, "exactly one byte more, at the end");
  assert.equal(Buffer.byteLength(text), 762);
  assert.deepEqual(validatePatch(text, POLICY), { ok: true, files: [GLOSSARY], violations: [], digest: sha256(text) });
  assert.deepEqual(gitCheck(text), { ok: true, message: "" });
});

test("P2 normalisation is minimal and deterministic", () => {
  const valid = newFilePatch(GLOSSARY, ["# Glossary", "", "Term: meaning"]);
  // A patch that ends with a line feed is returned as the very same text.
  for (const t of [valid, `${valid}\n`, valid.replace(/\n/g, "\r\n"), "x\n", "\n", "```diff\n```\n"]) assert.deepEqual(normalizePatch(t), { text: t, changed: false });
  // Without it: one line feed, nothing else - no trimming, no line-end conversion, no unwrapping.
  for (const t of [valid.slice(0, -1), "x", " x ", "\r\nx\r", "```diff\nx\n```", `\n\n${valid.slice(0, -1)}`, `${valid}\\ No newline at end of file`]) {
    const n = normalizePatch(t);
    assert.deepEqual(n, { text: `${t}\n`, changed: true });
    assert.deepEqual(normalizePatch(n.text), { text: n.text, changed: false }, "a second pass changes nothing");
  }
  // Empty, blank and non-text answers are not turned into something: they stay refused.
  for (const t of ["", " ", "\t ", "\r", undefined, null, 5, {}]) {
    assert.deepEqual(normalizePatch(t), { text: t, changed: false });
    assert.deepEqual(validatePatch(normalizePatch(t).text, POLICY).violations, ["empty patch"]);
  }
  assert.deepEqual(violations("\n"), ["empty patch"]);
  // What was wrong apart from the line feed is still wrong afterwards.
  for (const [t, re] of [["```diff\n" + valid + "```", /markdown code fence/], ["Here is the patch:\n" + valid.slice(0, -1), /content before first diff header/], [newFilePatch("src/App.tsx", ["x"]).slice(0, -1), /outside allowlist/],
    [newFilePatch(".github/workflows/x.yml", ["on: push"]).slice(0, -1), /protected directory/], [valid.replace("100644", "100755").slice(0, -1), /file mode 100755/]]) {
    has(normalizePatch(t).text, re);
  }
});

test("P3 with and without the final line feed: the same patch, the same digest, the same commit", () => {
  const withLf = newFilePatch(GLOSSARY, ["# Glossary", "", "Term: meaning"]);
  const without = withLf.slice(0, -1);
  assert.equal(validatePatch(withLf, POLICY).ok, true);
  assert.equal(validatePatch(without, POLICY).ok, false);
  assert.equal(normalizePatch(without).text, withLf);
  assert.equal(sha256(normalizePatch(without).text), sha256(normalizePatch(withLf).text));
  const trees = [withLf, normalizePatch(without).text].map((patch) => {
    const repo = tempRepo();
    const check = validatePatch(patch, POLICY);
    const pub = publish({ workdir: repo.dir, baseSha: repo.baseSha, key: "a".repeat(16), cycle: 0, patch, files: check.files });
    assert.deepEqual(pub.changedFiles, [GLOSSARY]);
    assert.equal(readFileSync(join(repo.dir, GLOSSARY), "utf8"), "# Glossary\n\nTerm: meaning\n");
    return repo.git(["rev-parse", `${pub.headSha}^{tree}`]);
  });
  assert.equal(trees[0], trees[1]);
  // The publisher itself repairs nothing: handed the raw answer, it fails as the real run did.
  const repo = tempRepo();
  assert.throws(() => publish({ workdir: repo.dir, baseSha: repo.baseSha, key: "b".repeat(16), cycle: 0, patch: without, files: [GLOSSARY] }), /patch does not apply: error: corrupt patch at/);
  assert.equal(repo.git(["status", "--porcelain"]), "", "and leaves the working copy clean");
});

const EDIT = "diff --git a/docs/aeo/poc/README.md b/docs/aeo/poc/README.md\nindex 1111111..2222222 100644\n--- a/docs/aeo/poc/README.md\n+++ b/docs/aeo/poc/README.md\n@@ -1 +1,3 @@\n # PoC\n+\n+See the glossary.\n";
const MULTI = newFilePatch(GLOSSARY, ["# Glossary", "", "Term: meaning"]) + EDIT + newFilePatch("docs/aeo/poc/NOTE.md", ["# Note"]);

test("P4 a patch for several files: accepted with the final line feed, refused without, accepted again once normalised", () => {
  const files = ["docs/aeo/poc/GLOSSARY.md", "docs/aeo/poc/NOTE.md", "docs/aeo/poc/README.md"];
  assert.deepEqual([validatePatch(MULTI, POLICY).ok, validatePatch(MULTI, POLICY).files, gitCheck(MULTI).ok], [true, files, true]);
  const raw = MULTI.slice(0, -1);
  assert.deepEqual(violations(raw), [`line ${MULTI.split("\n").length - 1}: the last line does not end with a line feed (missing final newline, or the patch is cut off)`]);
  assert.equal(gitCheck(raw).ok, false);
  assert.equal(normalizePatch(raw).text, MULTI);
  const repo = tempRepo();
  const pub = publish({ workdir: repo.dir, baseSha: repo.baseSha, key: "c".repeat(16), cycle: 0, patch: normalizePatch(raw).text, files });
  assert.deepEqual(pub.changedFiles, files);
  assert.equal(readFileSync(join(repo.dir, "docs/aeo/poc/README.md"), "utf8"), "# PoC\n\nSee the glossary.\n");
});

test("P5 hunk lengths that do not match the lines are refused with the line they belong to", () => {
  const p = (header, n = 3) => `diff --git a/${GLOSSARY} b/${GLOSSARY}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${GLOSSARY}\n${header}\n${["# Glossary", "", "Term: meaning"].slice(0, n).map((l) => `+${l}`).join("\n")}\n`;
  assert.equal(validatePatch(p("@@ -0,0 +1,3 @@"), POLICY).ok, true);
  // Declared more than there is: the hunk is still open at the end.
  has(p("@@ -0,0 +1,4 @@"), /^line 6: hunk is shorter than its header declares \(0 old and 1 new line\(s\) missing/);
  has(p("@@ -0,0 +1,30 @@"), /^line 6: hunk is shorter than its header declares \(0 old and 27 new/);
  has(p("@@ -2,2 +1,3 @@"), /^line 6: hunk is shorter than its header declares \(2 old and 0 new/);
  assert.equal(gitCheck(p("@@ -0,0 +1,4 @@")).ok, false);
  // Declared fewer: git would apply the first lines and silently drop the rest. Here it is refused.
  has(p("@@ -0,0 +1,2 @@"), /^line 9: content after the end of the hunk at line 6 \(more lines than its header declares\)/);
  has(p("@@ -0,0 +1,2 @@"), /unexpected line outside hunk/);
  assert.equal(gitCheck(p("@@ -0,0 +1,2 @@")).ok, true, "git alone does not notice");
  // Too many lines of one side inside the hunk.
  has(`diff --git a/docs/aeo/poc/README.md b/docs/aeo/poc/README.md\n--- a/docs/aeo/poc/README.md\n+++ b/docs/aeo/poc/README.md\n@@ -1,1 +1,3 @@\n-# PoC\n-gone\n+x\n`, /^line 6: more lines than the hunk header at line 4 declares/);
  // An open hunk followed by the next file.
  has(p("@@ -0,0 +1,5 @@") + EDIT, /^line 6: hunk is shorter than its header declares/);
  // Headers that are not hunk headers.
  for (const h of ["@@ -0,0 +1,3", "@@ -0,0 @@", "@@ 0,0 1,3 @@", "@@ -a,b +c,d @@", "@@ -0,0 +1,3 @"]) has(p(h), /hunk header is not of the form|unexpected line outside hunk/);
  for (const h of ["@@ -0,0 +1,3", "@@ -a,b +c,d @@"]) assert.equal(validatePatch(p(h), POLICY).ok, false);
});

test("P6 damaged patches are refused with a diagnosis", () => {
  const valid = newFilePatch(GLOSSARY, ["# Glossary", "", "Term: meaning"]);
  const lines = valid.split("\n");
  const without = (i) => lines.filter((_, n) => n !== i).join("\n");
  for (const [name, patch, re] of [
    ["markdown fence", "```diff\n" + valid + "```\n", /^line 1: markdown code fence; the answer must be the patch alone$/],
    ["prose before", "Here is the patch.\n\n" + valid, /content before first diff header/],
    ["prose after", valid + "This adds the glossary.\n", /unexpected line outside hunk: This adds/],
    ["no '+++' line", without(4), /^line 1: file header is incomplete \(one of '--- ' and '\+\+\+ ' is missing\)$/],
    ["no '---' line", without(3), /^line 4: '\+\+\+ ' line without a '--- ' line before it$/],
    ["hunk before the file header", [lines[0], lines[1], lines[2], lines[5], lines[6], lines[7], lines[8], lines[3], lines[4], ""].join("\n"), /^line 4: hunk before the file header/],
    ["file header without a hunk", lines.slice(0, 5).join("\n") + "\n", /^line 1: diff header without a hunk \(nothing to apply for this file; cut off\?\)$/],
    ["a diff header and nothing else", lines[0] + "\n", /^line 1: diff header without a hunk/],
    ["two '---' lines", [...lines.slice(0, 4), lines[3], ...lines.slice(4)].join("\n"), /^line 5: second '--- ' line for one file$/],
    ["a hunk line without its sign", valid.replace("+Term: meaning", "Term: meaning"), /^line 9: a hunk line must begin with ' ', '\+', '-' or '\\' \(hunk at line 6 is still open\)$/],
    ["no diff header at all", "--- /dev/null\n+++ b/" + GLOSSARY + "\n@@ -0,0 +1 @@\n+x\n", /no diff header found|content before first diff header/],
    ["Windows line ends", valid.replace(/\n/g, "\r\n"), /^line 2: carriage return at the end of a header line \(Windows line ends\); every line must end with LF alone$/],
    ["a NUL byte", valid.replace("Term", "Te\u0000rm"), /NUL byte in patch/],
  ]) {
    const r = validatePatch(patch, POLICY);
    assert.equal(r.ok, false, name);
    assert.ok(r.violations.some((v) => re.test(v)), `${name}: expected ${re} in ${JSON.stringify(r.violations)}`);
  }
});

test("P7 a patch cut off anywhere is refused, normalised or not - except inside the last line of a file, which no syntax can show", () => {
  const first = newFilePatch(GLOSSARY, ["# Glossary", "", "Term: meaning"]);
  const full = first + EDIT;
  const complete = new Set([first.split("\n").length - 1, full.split("\n").length - 1]); // line counts of the two complete patches
  let refused = 0, raw = 0;
  for (let cut = 0; cut < full.length; cut++) {
    const prefix = full.slice(0, cut);
    // As it arrives: only a cut exactly after a line feed that completes a file's diff can be valid.
    const asIs = validatePatch(prefix, POLICY);
    if (asIs.ok) { raw++; assert.ok(prefix === first, `cut ${cut}: only the complete first file may pass unnormalised`); }
    const n = normalizePatch(prefix).text;
    const r = validatePatch(n, POLICY);
    if (!r.ok) { refused++; assert.ok(r.violations.length > 0); continue; }
    assert.ok(complete.has(n.split("\n").length - 1), `cut ${cut} passed with ${n.split("\n").length - 1} lines: ${JSON.stringify(n.slice(-60))}`);
    assert.equal(gitCheck(n).ok, true, `cut ${cut}: what the validator accepts, git accepts`);
  }
  assert.equal(raw, 1);
  assert.ok(refused > full.length * 0.8, `${refused} of ${full.length} cuts refused`);
  // The exception, stated: a cut inside the last line leaves a well-formed patch with a shorter line.
  const inLastLine = normalizePatch(full.slice(0, -5)).text;
  assert.equal(validatePatch(inLastLine, POLICY).ok, true);
  // That case is stopped earlier: an answer that hit the output limit is never stored as usable
  // (adapters: stop_reason other than end_turn -> "incomplete answer"; see adapters.test.mjs).
});

test("P8 the digest is of the validated text; validation never changes it", () => {
  for (const t of [ORIGINAL, `${ORIGINAL}\n`, MULTI, MULTI.slice(0, -1), "", "x"]) {
    assert.equal(validatePatch(t, POLICY).digest, sha256(t ?? ""));
  }
  assert.notEqual(validatePatch(ORIGINAL, POLICY).digest, validatePatch(`${ORIGINAL}\n`, POLICY).digest);
});

test("P9 the developer instruction states the contract the validator enforces", () => {
  const text = readFileSync(new URL("../instructions/developer.md", import.meta.url), "utf8");
  for (const re of [/^## Patch contract$/m, /nothing else/, /no Markdown code fence/, /diff --git a\/<path> b\/<path>/, /new file mode 100644/, /--- \/dev\/null/, /The counts are exact/,
    /including the very last line of the answer/, /No carriage returns/, /handed to `git apply` unchanged/]) assert.match(text, re);
  // The instruction promises no repair, and names none.
  assert.equal(/recount|will be fixed|will be repaired|retry|try again/i.test(text), false);
  assert.equal(text.endsWith("\n"), true);
});
