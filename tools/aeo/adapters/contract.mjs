// What both adapters do in the same way around a paid request:
//   size check -> count -> bound -> last look at stop signal and reservation -> one model request -> contract check
// Every way out says how far the request got, because the ledger books by that:
//   nothing sent | count sent or possibly sent | model request sent or possibly sent

import { AdapterError } from "./http.mjs";
import { MAX_INPUT_TOKENS, MAX_REQUEST_BYTES, allowedInputTokens, maxRequestMicro, usedInputTokens } from "../pricing.mjs";

/** Tokens a provider may add around the content (roles, boundaries, its own framing). Generous on purpose. */
export const FRAMING_TOKENS = 4096;

/** Nothing has left the process. */
export const refuse = (nosend, message) => new AdapterError(message, false, { nosend, counted: null });

/** Size of the largest body that would be sent. Refuses before any request when it is too large. */
export function checkSize(...bodies) {
  const bytes = Math.max(...bodies.map((b) => Buffer.byteLength(b)));
  if (bytes > MAX_REQUEST_BYTES) throw refuse("input-limit", `request of ${bytes} bytes is above the limit of ${MAX_REQUEST_BYTES}`);
  return bytes;
}

/**
 * The count request failed or returned something unusable. It may have reached the provider, and
 * whether it is billed is not known for every provider, so it is never booked as free: `counted`
 * carries the request size in bytes as an upper bound for its tokens.
 */
export const countFailed = (why, bytes) => new AdapterError(`token count failed: ${why}`, false, { nosend: "count", counted: bytes + FRAMING_TOKENS });

/** @returns the count, checked against the input ceiling and the reservation. */
export function checkCount(counted, { model, maxOutputTokens, reservedMicro, bytes }) {
  if (!Number.isSafeInteger(counted) || counted <= 0) throw countFailed("unusable count", bytes);
  // A count above the request size is impossible; it is booked by the request size like a failed count.
  if (counted > bytes + FRAMING_TOKENS) throw countFailed("count is larger than the request", bytes);
  if (counted > MAX_INPUT_TOKENS) throw new AdapterError(`input of ${counted} tokens is above the limit of ${MAX_INPUT_TOKENS}`, false, { nosend: "input-limit-count", counted });
  const bound = maxRequestMicro(model, { inputTokens: counted, maxOutputTokens });
  if (bound === null || bound > reservedMicro) throw new AdapterError("request could exceed its reservation", false, { nosend: "bound", counted });
  return counted;
}

/**
 * Last look before the model request: the caller checks the live stop signal and that the
 * reservation is still held for this execution. Anything but a clear "go" stops here - also an
 * error in the check itself.
 * @param {undefined|(() => Promise<null|{nosend:string,error:string}>|null|{nosend:string,error:string})} beforeInference
 */
export async function lastLook(beforeInference, counted) {
  if (typeof beforeInference !== "function") return;
  let verdict;
  try { verdict = await beforeInference({ counted }); }
  catch (e) { verdict = { nosend: "stop-after-count", error: `check before the model request failed: ${String(e?.message ?? e).slice(0, 80)}` }; }
  if (verdict === null) return;
  const nosend = ["stop-after-count", "ledger-after-count"].includes(verdict?.nosend) ? verdict.nosend : "stop-after-count";
  throw new AdapterError(String(verdict?.error ?? "stopped before the model request"), false, { nosend, counted });
}

/**
 * Usage is only handed on as trustworthy when the answer kept to the contract. Otherwise the
 * ledger must not price it at standard rates: it gets a marker it cannot price, books the whole
 * reservation and locks the budget.
 */
export const distrusted = (why) => ({ untrusted: String(why).slice(0, 80) });

/** The provider must not have used more input than allowed for the count, nor more output than the limit. */
export function usageProblem(model, usage, counted, maxOutputTokens) {
  const used = usedInputTokens(model, usage), allowed = allowedInputTokens(counted);
  if (used === null || allowed === null) return "usage not readable";
  if (used > allowed) return `input usage ${used} above the allowed ${allowed}`;
  if (!Number.isSafeInteger(usage.output_tokens) || usage.output_tokens > maxOutputTokens) return "output usage above the limit";
  return null;
}

/** `model`, or a dated snapshot of exactly that model (the providers may answer an alias with its snapshot). */
export const sameModel = (answered, model, snapshot) => answered === model || (typeof answered === "string" && answered.startsWith(`${model}-`) && snapshot.test(answered.slice(model.length + 1)));
