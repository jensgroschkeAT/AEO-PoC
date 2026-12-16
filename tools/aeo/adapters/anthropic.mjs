// Development agent: one Messages API request. No tools, no agent loop, no
// shell, no network access for the model. The answer is text and nothing else.
// Before the request the provider's token counting endpoint gives the input
// size, so the cost bound rests on the provider's own count.

import { requestJson, AdapterError } from "./http.mjs";
import { maxRequestMicro } from "../pricing.mjs";

const BASE = "https://api.anthropic.com/v1";
export const ENDPOINT = `${BASE}/messages`;
export const COUNT_ENDPOINT = `${BASE}/messages/count_tokens`;
const auth = (apiKey) => ({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" });
const COMPLETE = ["end_turn", "stop_sequence"];

/** Free availability check for the runbook preflight: no model is called. */
export async function modelAvailable({ apiKey, model, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  const json = await requestJson({ method: "GET", url: `${BASE}/models/${encodeURIComponent(model)}`, headers: auth(apiKey), timeoutMs, fetchImpl });
  return json?.id === model;
}

export async function callAnthropic({ apiKey, model, system, user, maxOutputTokens, reservedMicro, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  const messages = [{ role: "user", content: user }];
  let counted;
  try {
    const c = await requestJson({ url: COUNT_ENDPOINT, headers: auth(apiKey), body: JSON.stringify({ model, system, messages }), timeoutMs, fetchImpl });
    counted = c?.input_tokens;
  } catch (e) { throw new AdapterError(`token count failed: ${e.message}`, false, { counted: null }); } // counting is not a model call
  const bound = maxRequestMicro(model, { inputTokens: counted, maxOutputTokens });
  if (bound === null || bound > reservedMicro) throw new AdapterError("request could exceed its reservation", false, { counted });
  let json;
  try { json = await requestJson({ url: ENDPOINT, headers: auth(apiKey), body: JSON.stringify({ model, max_tokens: maxOutputTokens, system, messages }), timeoutMs, fetchImpl }); }
  catch (e) { throw new AdapterError(e.message, true, { counted }); }
  const usage = json?.usage ?? null;
  const bad = (why) => new AdapterError(why, true, { counted, usage }); // usage is passed on so the real cost is booked
  if (json?.type !== "message" || json.model !== model || !Array.isArray(json.content)) throw bad("unexpected response shape");
  if (json.content.some((b) => b?.type !== "text" && b?.type !== "thinking" && b?.type !== "redacted_thinking")) throw bad("unexpected content block");
  if (!COMPLETE.includes(json.stop_reason)) throw bad(`incomplete answer (stop_reason ${String(json.stop_reason).slice(0, 30)})`);
  const text = json.content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
  return { text, usage, counted, requestId: String(json.id ?? "") };
}
