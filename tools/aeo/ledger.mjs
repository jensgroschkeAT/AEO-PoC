// AEO central state: cycle counters, order locks and the cumulative budget.
// The ledger is the only source of truth for cycles and spend. Nothing is read
// from issue or PR comments. Every write is a compare-and-swap, so two
// concurrent writers can never both succeed.
//
// Stores: MemoryStore (tests), FileStore (exclusive lock file, safe across
// processes on one machine), GitRefStore (a Git branch that is only ever moved
// forward: locally by `update-ref <new> <old>`, remotely by a plain push that
// the server rejects when it is not a fast-forward; never a force push).

import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// All amounts are integer micro-USD. Nothing is rounded anywhere in the ledger.
export const DEFAULTS = { capMicro: 50_000_000, warnMicro: 40_000_000, reserveMicro: 5_000_000, maxCycles: 3, maxActiveOrders: 1 };
const ACTIVE = ["running", "aeo:in-review"];
const ZERO = "0".repeat(40);

export function emptyState(overrides = {}, genesis = randomBytes(12).toString("hex")) {
  return {
    version: 0,
    genesis, // identifies this ledger; a re-created ledger has a different one
    limits: { ...DEFAULTS, ...overrides },
    budget: { spentMicro: 0, reservedMicro: 0, locked: false, lockReason: null },
    orders: {},
    reservations: {},
    charges: [],
  };
}

export class ConflictError extends Error {}
export class RefusedError extends Error {}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const round = (n) => n;
const validMicro = (n) => Number.isSafeInteger(n) && n >= 0;

export class LedgerMissingError extends Error {}
export class TamperError extends Error {}

export class MemoryStore {
  constructor(state = emptyState()) { this.raw = JSON.stringify(state); }
  read() { return JSON.parse(this.raw); }
  write(state, expectedVersion) {
    if (JSON.parse(this.raw).version !== expectedVersion) throw new ConflictError("stale ledger version");
    this.raw = JSON.stringify(state);
  }
}

/** File with an exclusive lock file. The lock is never broken automatically. */
export class FileStore {
  constructor(path, initial = emptyState(), { lockWaitMs = 5000 } = {}) {
    this.path = path;
    this.lock = `${path}.lock`;
    this.lockWaitMs = lockWaitMs;
    if (!existsSync(path)) {
      try { writeFileSync(path, JSON.stringify(initial, null, 2), { flag: "wx" }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
  }
  read() { return JSON.parse(readFileSync(this.path, "utf8")); }
  write(state, expectedVersion) {
    const deadline = Date.now() + this.lockWaitMs;
    let fd;
    for (;;) {
      try { fd = openSync(this.lock, "wx"); break; } // O_EXCL: atomic across processes
      catch (e) {
        if (e.code !== "EEXIST") throw e;
        if (Date.now() > deadline) throw new ConflictError("ledger lock not available");
        sleep(5 + Math.floor(Math.random() * 20));
      }
    }
    try {
      if (this.read().version !== expectedVersion) throw new ConflictError("stale ledger version");
      const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), { flag: "wx" });
      renameSync(tmp, this.path);
    } finally {
      closeSync(fd);
      unlinkSync(this.lock);
    }
  }
}

/** Ledger as a chain of commits on one ref. A write is one commit on top of the commit that was read. */
export class GitRefStore {
  /**
   * @param {object} o
   * @param {boolean} [o.bootstrap]      only true may create the ledger; otherwise a missing ledger is an error
   * @param {string}  [o.expectGenesis]  the genesis recorded outside the ledger; a different one means it was re-created
   * @param {string}  [o.notBefore]      a tip seen earlier in this run; the ledger must descend from it
   */
  constructor(repoDir, { ref = "refs/heads/aeo-ledger", remote = null, initial = null, bootstrap = false, expectGenesis = null, notBefore = null } = {}) {
    Object.assign(this, { repoDir, ref, remote, initial, bootstrap, expectGenesis, notBefore, tip: null });
  }
  git(args, input) {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: this.repoDir, encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    }).trim();
  }
  currentTip() {
    if (this.remote) {
      const line = this.git(["ls-remote", this.remote, this.ref]);
      if (!line) return null;
      const sha = line.split(/\s+/)[0];
      this.git(["fetch", "-q", this.remote, this.ref]);
      return sha;
    }
    try { return this.git(["rev-parse", "--verify", "-q", this.ref]); } catch { return null; }
  }
  read() {
    this.tip = this.currentTip();
    if (!this.tip) {
      // A missing ledger never silently becomes a fresh budget.
      if (!this.bootstrap) throw new LedgerMissingError("ledger not found; bootstrap is an explicit one-time act");
      return structuredClone(this.initial ?? emptyState());
    }
    const state = JSON.parse(this.git(["show", `${this.tip}:ledger.json`]));
    if (this.expectGenesis && state.genesis !== this.expectGenesis) throw new TamperError("ledger genesis differs from the recorded one");
    // One commit per version and no merges: a hand-made or rewritten history does not pass.
    if (Number(this.git(["rev-list", "--count", this.tip])) !== state.version || this.git(["rev-list", "--merges", "--count", this.tip]) !== "0") {
      throw new TamperError("ledger history does not match its version");
    }
    if (this.notBefore) {
      try { this.git(["merge-base", "--is-ancestor", this.notBefore, this.tip]); }
      catch { throw new TamperError("ledger was rolled back or replaced during the run"); }
    }
    return state;
  }
  write(state, expectedVersion) {
    const base = this.tip;
    if (!base && !this.bootstrap) throw new LedgerMissingError("ledger not found");
    const blob = this.git(["hash-object", "-w", "--stdin"], JSON.stringify(state, null, 2));
    const tree = this.git(["mktree"], `100644 blob ${blob}\tledger.json\n`);
    const env = ["-c", "user.name=aeo-ledger", "-c", "user.email=aeo-ledger@users.noreply.github.com"];
    const commit = this.git([...env, "commit-tree", tree, ...(base ? ["-p", base] : []), "-m", `ledger v${expectedVersion + 1} ${randomBytes(8).toString("hex")}`]); // nonce: two writers must never produce the same commit
    try {
      if (this.remote) this.git(["push", "-q", this.remote, `${commit}:${this.ref}`]); // plain push to a branch: only a fast-forward is accepted
      else this.git(["update-ref", this.ref, commit, base ?? ZERO]); // atomic: fails unless the ref still equals base
    } catch {
      throw new ConflictError("ledger ref moved");
    }
    this.tip = commit;
  }
}

export class Ledger {
  constructor(store) { this.store = store; }

  /** Read-modify-write with compare-and-swap; retries on conflict. */
  update(fn, attempts = 60) {
    for (let i = 0; i < attempts; i++) {
      const state = this.store.read();
      const expected = state.version;
      const result = fn(state);
      state.version = expected + 1;
      try { this.store.write(state, expected); return result; }
      catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        sleep(Math.floor(Math.random() * 15 * (i + 1)));
      }
    }
    throw new ConflictError("ledger update failed after retries");
  }

  snapshot() { return this.store.read(); }

  /** Budget that may still be reserved. The reserve is never available. */
  remainingMicro(state = this.store.read()) {
    const l = state.limits;
    return round(l.capMicro - (l.reserveMicro ?? 0) - state.budget.spentMicro - state.budget.reservedMicro);
  }

  #lockIfOver(s, why) {
    const over = round(s.budget.spentMicro + s.budget.reservedMicro) > round(s.limits.capMicro - (s.limits.reserveMicro ?? 0));
    if (over || why) { s.budget.locked = true; s.budget.lockReason = why ?? "spend exceeds usable budget"; }
  }

  /** Books every still-held reservation of an order at its maximum (a request may have been sent). */
  #reconcile(s, orderId) {
    let n = 0;
    for (const r of Object.values(s.reservations)) {
      if (r.orderId === orderId && r.state === "held") {
        s.budget.reservedMicro = round(s.budget.reservedMicro - r.maxMicro);
        s.budget.spentMicro = round(s.budget.spentMicro + r.maxMicro);
        r.state = "reconciled-charged";
        r.actualMicro = r.maxMicro;
        n++;
      }
    }
    this.#lockIfOver(s);
    return n;
  }

  /** Claims an order. A repeated start never repeats work; parallel work is refused. */
  /** @param {{maxCycles?: number}} [opts] a rework limit for this order; it can only be lower than the ledger's limit */
  openOrder(orderId, key, { maxCycles } = {}) {
    if (maxCycles !== undefined && !(Number.isSafeInteger(maxCycles) && maxCycles >= 0)) throw new RefusedError("rework limit must be a non-negative integer");
    return this.update((s) => {
      const existing = s.orders[orderId];
      const active = (o) => ACTIVE.includes(o.status);
      if (existing && existing.status === "running") throw new RefusedError("order already running");
      if (existing && existing.key === key && existing.status !== "aeo:failed") return { resumed: true, order: existing };
      if (existing && active(existing)) throw new RefusedError("order already active with a different key");
      if (Object.values(s.orders).filter(active).length >= s.limits.maxActiveOrders) throw new RefusedError("too many active orders");
      if (existing) this.#reconcile(s, orderId);
      if (s.budget.locked) throw new RefusedError(`budget locked: ${s.budget.lockReason}`);
      s.orders[orderId] = {
        key, status: "running", cycles: existing?.cycles ?? 0, attempt: (existing?.attempt ?? 0) + 1,
        headSha: null, history: existing?.history ?? [],
        // A fresh attempt may lower the limit of the order, never raise it.
        ...(Math.min(maxCycles ?? Infinity, existing?.maxCycles ?? Infinity, s.limits.maxCycles) < s.limits.maxCycles
          ? { maxCycles: Math.min(maxCycles ?? Infinity, existing?.maxCycles ?? Infinity) } : {}),
      };
      return { resumed: false, order: s.orders[orderId] };
    });
  }

  /** For an order whose run died: charge what was held and mark it failed. Explicit, never automatic. */
  recoverOrder(orderId, reason = "run did not finish") {
    return this.update((s) => {
      const o = s.orders[orderId];
      if (!o) throw new RefusedError("unknown order");
      const charged = this.#reconcile(s, orderId);
      o.attempt += 1; // fences every writer of the dead run
      o.status = "aeo:failed";
      o.reason = reason;
      o.history.push("aeo:failed");
      return { charged };
    });
  }

  /** Fencing: a writer that holds an outdated attempt number (an old runner) is refused. */
  #fenced(o, fence) {
    if (fence !== undefined && fence !== o.attempt) throw new RefusedError(`fenced: attempt ${fence} is not current (${o.attempt})`);
  }

  setStatus(orderId, status, extra = {}, fence) {
    return this.update((s) => {
      const o = s.orders[orderId];
      if (!o) throw new RefusedError("unknown order");
      this.#fenced(o, fence);
      if (status === "aeo:failed" || status === "aeo:stopped") this.#reconcile(s, orderId);
      o.status = status;
      Object.assign(o, extra);
      o.history.push(status);
      return o;
    });
  }

  nextCycle(orderId, fence) {
    return this.update((s) => {
      const o = s.orders[orderId];
      if (!o) throw new RefusedError("unknown order");
      this.#fenced(o, fence);
      if (o.cycles >= Math.min(s.limits.maxCycles, o.maxCycles ?? Infinity)) throw new RefusedError("rework limit reached");
      o.cycles += 1;
      return o.cycles;
    });
  }

  /** Hard reservation before any paid call. An id can be used exactly once, in any state. */
  reserve(reservationId, orderId, maxMicro, fence, meta = null) {
    return this.update((s) => {
      if (s.reservations[reservationId]) throw new RefusedError("reservation id already used");
      if (fence !== undefined) {
        const o = s.orders[orderId];
        if (!o || o.status === "aeo:failed" || o.status === "aeo:stopped") throw new RefusedError("order is not active");
        this.#fenced(o, fence);
      }
      if (s.budget.locked) throw new RefusedError(`budget locked: ${s.budget.lockReason}`);
      if (!validMicro(maxMicro) || maxMicro === 0) throw new RefusedError("reservation needs a positive integer maximum");
      const remaining = this.remainingMicro(s);
      if (maxMicro > remaining) throw new RefusedError(`budget: needs ${maxMicro}, remaining ${remaining}`);
      s.budget.reservedMicro = round(s.budget.reservedMicro + maxMicro);
      s.reservations[reservationId] = { orderId, maxMicro, state: "held", ...(meta ? { meta } : {}) };
      const committed = round(s.budget.spentMicro + s.budget.reservedMicro);
      return { ...s.reservations[reservationId], warn: committed >= s.limits.warnMicro };
    });
  }

  /**
   * Settles with the real cost. Nothing is capped: an overrun is booked in
   * full and locks the budget. A missing or invalid figure books the maximum
   * and locks as well, because the true cost is then unknown.
   */
  /** @param {{outcome?: string}} [note] how far the request got; recorded with the reservation */
  settle(reservationId, actualMicro, { outcome } = {}) {
    return this.update((s) => {
      const r = s.reservations[reservationId];
      if (!r || r.state !== "held") throw new RefusedError("no held reservation");
      s.budget.reservedMicro = round(s.budget.reservedMicro - r.maxMicro);
      let reason = null;
      if (!validMicro(actualMicro)) {
        r.actualMicro = r.maxMicro; r.state = "settled-unknown-cost"; reason = `invalid cost reported for ${reservationId}`;
      } else {
        r.actualMicro = actualMicro; r.state = actualMicro > r.maxMicro ? "settled-overrun" : "settled";
        if (actualMicro > r.maxMicro) reason = `cost ${r.actualMicro} above reserved ${r.maxMicro} for ${reservationId}`;
      }
      if (outcome) r.outcome = String(outcome).slice(0, 40);
      s.budget.spentMicro = round(s.budget.spentMicro + r.actualMicro);
      this.#lockIfOver(s, reason);
      return { ...r, locked: s.budget.locked };
    });
  }

  /** Aborted call: charged in full unless it is proven that no request was sent. */
  /**
   * Ends a reservation without a cost figure. `requestSent: false` releases it and is only for
   * cases where it is proven that no model request left; the default books it in full.
   * `outcome` records how far the request got (nothing-sent, count-sent, count-possibly-sent, ...).
   */
  abort(reservationId, { requestSent = true, outcome } = {}) {
    return this.update((s) => {
      const r = s.reservations[reservationId];
      if (!r || r.state !== "held") return r ?? null;
      s.budget.reservedMicro = round(s.budget.reservedMicro - r.maxMicro);
      if (requestSent) { s.budget.spentMicro = round(s.budget.spentMicro + r.maxMicro); r.actualMicro = r.maxMicro; }
      r.state = requestSent ? "aborted-charged" : "released";
      if (outcome) r.outcome = String(outcome).slice(0, 40);
      this.#lockIfOver(s);
      return r;
    });
  }

  /** Non-model cost (runner minutes, setup). Counts against the same budget. */
  charge(micro, reason) {
    return this.update((s) => {
      if (!validMicro(micro)) throw new RefusedError("charge needs a non-negative integer amount");
      s.budget.spentMicro = round(s.budget.spentMicro + micro);
      s.charges.push({ micro, reason: String(reason).slice(0, 200) });
      this.#lockIfOver(s);
      return { locked: s.budget.locked };
    });
  }

  /**
   * Corrects the booking of a model request that was booked at its maximum only because the cost
   * could not be computed at the time (state `settled-unknown-cost`). Nothing that exists is changed
   * or removed: the reservation keeps its state and its booked amount, and the correction is a new
   * entry in `corrections` with the difference. The ledger's history (one commit per version) shows
   * the booking and the correction side by side. The lock stays; lifting it is a separate act.
   *   - once per reservation, only downwards or equal, never above the reservation
   *   - only for a request whose usage the provider reported (`model-request-sent`)
   * @param {{by: string, evidence: string}} who  who decided, and where the figures come from
   */
  correctUnknownCost(reservationId, correctedMicro, { by, evidence } = {}) {
    return this.update((s) => {
      const r = s.reservations[reservationId];
      if (!r) throw new RefusedError("unknown reservation");
      if (r.state !== "settled-unknown-cost" || r.outcome !== "model-request-sent") throw new RefusedError("only a model request booked at its maximum for an unknown cost can be corrected");
      if ((s.corrections ?? []).some((c) => c.reservationId === reservationId)) throw new RefusedError("this reservation was already corrected");
      if (!validMicro(correctedMicro) || correctedMicro === 0 || correctedMicro > r.actualMicro || correctedMicro > r.maxMicro) throw new RefusedError("the corrected amount must be a positive integer not above what was booked");
      if (!by || !evidence) throw new RefusedError("a correction needs a name and its evidence");
      const deltaMicro = correctedMicro - r.actualMicro;
      if (!validMicro(s.budget.spentMicro + deltaMicro)) throw new RefusedError("the correction does not fit the ledger");
      s.budget.spentMicro = round(s.budget.spentMicro + deltaMicro);
      (s.corrections ??= []).push({ reservationId, bookedMicro: r.actualMicro, correctedMicro, deltaMicro, by: String(by).slice(0, 60), evidence: String(evidence).slice(0, 300), version: s.version + 1 });
      return { bookedMicro: r.actualMicro, correctedMicro, deltaMicro, spentMicro: s.budget.spentMicro, locked: s.budget.locked };
    });
  }

  /** What an order has really cost: its bookings with every correction applied. */
  static effectiveMicro(state, reservationId) {
    const r = state.reservations?.[reservationId];
    if (!r || !validMicro(r.actualMicro)) return null;
    return (state.corrections ?? []).filter((c) => c.reservationId === reservationId).reduce((a, c) => a + c.deltaMicro, r.actualMicro);
  }

  /**
   * Only a deliberate, recorded act lifts a lock. It is refused when nothing is locked, and while
   * the spend is above the usable budget - then the lock is the budget itself.
   */
  unlockBudget(by, note) {
    return this.update((s) => {
      if (!s.budget.locked) throw new RefusedError("the budget is not locked");
      if (round(s.budget.spentMicro + s.budget.reservedMicro) > round(s.limits.capMicro - (s.limits.reserveMicro ?? 0))) throw new RefusedError("spend exceeds the usable budget; it cannot be unlocked");
      s.charges.push({ micro: 0, reason: `unlock by ${by}: ${String(note).slice(0, 200)}`, lifted: String(s.budget.lockReason ?? "").slice(0, 200) });
      s.budget.locked = false; s.budget.lockReason = null;
    });
  }
}
