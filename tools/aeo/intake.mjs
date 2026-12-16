// Safe intake of a file produced by an untrusted job. No archive is ever
// unpacked here: the producing job uploads plain files, and this reads exactly
// one expected regular file of limited size. A digest proves integrity in
// transit, not authenticity; content rules are checked afterwards.

import { readdirSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function readUntrustedFile(dir, name, { maxBytes }) {
  const entries = readdirSync(dir);
  if (entries.length !== 1 || entries[0] !== name) throw new Error(`expected exactly one file '${name}', found: ${entries.slice(0, 5).join(", ") || "nothing"}`);
  const st = lstatSync(join(dir, name));
  if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular file");
  if (st.nlink !== 1) throw new Error("hard-linked file");
  if (st.size > maxBytes) throw new Error(`file larger than ${maxBytes} bytes`);
  const buf = readFileSync(join(dir, name));
  if (buf.includes(0)) throw new Error("binary content");
  return buf.toString("utf8");
}
