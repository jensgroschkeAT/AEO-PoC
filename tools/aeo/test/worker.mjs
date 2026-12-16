// Child process for the concurrency tests: tries N reservations of 1 USD each
// against a shared ledger and reports how many it obtained.
import { Ledger, FileStore, GitRefStore, RefusedError } from "../ledger.mjs";

const [kind, target, name, n, remote] = process.argv.slice(2);
const store = kind === "file" ? new FileStore(target) : new GitRefStore(target, remote ? { remote } : {});
const ledger = new Ledger(store);
let got = 0;
for (let i = 0; i < Number(n); i++) {
  try { ledger.reserve(`${name}-${i}`, "shared", 1_000_000); got++; }
  catch (e) { if (!(e instanceof RefusedError)) throw e; }
  ledger.update((s) => { s.counter = (s.counter ?? 0) + 1; });
}
console.log(got);
