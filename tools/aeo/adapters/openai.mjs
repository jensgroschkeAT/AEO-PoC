// Review agent: one Responses API request. No tools, nothing stored at the
// provider, no agent loop. The answer is text that must parse as a verdict.
// The input size comes from the provider's input token counting endpoint.

import { requestJson, AdapterError } from "./http.mjs";
import { maxRequestMicro } from "../pricing.mjs";

const BASE = "https://api.openai.com/v1";
export const ENDPOINT = `${BASE}/responses`;
export const COUNT_ENDPOINT = `${BASE}/responses/input_tokens`;
const auth = (apiKey) => ({ authorization: `Bearer ${apiKey}` });

/** Free availability check for the runbook preflight: no model is called. */
export async function modelAvailable({ apiKey, model, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  const json = await requestJson({ method: "GET", url: `${BASE}/models/${encodeURIComponent(model)}`, headers: auth(apiKey), timeoutMs, fetchImpl });
  return json?.id === model;
}

export async function callOpenAI({ apiKey, model, system, user, maxOutputTokens, reservedMicro, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  let counted;
  try {
    const c = await requestJson({ url: COUNT_ENDPOINT, headers: auth(apiKey), body: JSON.stringify({ model, instructions: system, input: user }), timeoutMs, fetchImpl });
    if (c?.object !== "response.input_tokens") throw new Error("unexpected count response");
    counted = c.input_tokens;
  } catch (e) { throw new AdapterError(`token count failed: ${e.message}`, false, { counted: null }); }
  const bound = maxRequestMicro(model, { inputTokens: counted, maxOutputTokens });
  if (bound === null || bound > reservedMicro) throw new AdapterError("request could exceed its reservation", false, { counted });
  let json;
  try { json = await requestJson({ url: ENDPOINT, headers: auth(apiKey), body: JSON.stringify({ model, instructions: system, input: user, max_output_tokens: maxOutputTokens, store: false, tools: [] }), timeoutMs, fetchImpl }); }
  catch (e) { throw new AdapterError(e.message, true, { counted }); }
  const usage = json?.usage ?? null;
  const bad = (why) => new AdapterError(why, true, { counted, usage });
  if (json?.object !== "response" || !Array.isArray(json.output)) throw bad("unexpected response shape");
  if (json.model !== model) throw bad("answered by a different model");
  if (json.status !== "completed" || json.incomplete_details != null || json.error != null) throw bad(`incomplete answer (status ${String(json.status).slice(0, 30)})`);
  if (json.output.some((o) => o?.type !== "message" && o?.type !== "reasoning")) throw bad("unexpected output item");
  const text = json.output.filter((o) => o.type === "message").flatMap((o) => o.content ?? []).filter((c) => c?.type === "output_text").map((c) => String(c.text ?? "")).join("");
  return { text, usage, counted, requestId: String(json.id ?? "") };
}
