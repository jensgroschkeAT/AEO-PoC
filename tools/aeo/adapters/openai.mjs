// Review agent: one Responses API request. No tools, nothing stored at the
// provider, no background run, no agent loop. The answer is text that must parse as a verdict.
// Standard processing only: never flex, priority/fast, ultrafast or batch.
// Contract as documented on 2026-12-17 (sources: PRICE_SOURCES in pricing.mjs):
//   count    POST /v1/responses/input_tokens -> { object: "response.input_tokens", input_tokens };
//            documented as the exact input count; whether it is billed is not documented
//   request  service_tier "default" (standard price; "auto" would follow a project setting)
//   answer   service_tier must be "default" (the response names the tier actually used when the
//            parameter is set); model is the requested id or a dated snapshot of it;
//            tool_usage (hosted tools, billed apart from usage), when present, must be all zero;
//            usage.input_tokens_details may carry cache_write_tokens and their split by retention
//            (prompt caching is automatic; see pricing.mjs for the rates)

import { requestJson, AdapterError } from "./http.mjs";
import { checkCount, checkSize, countFailed, distrusted, lastLook, refuse, sameModel, usageProblem } from "./contract.mjs";

const BASE = "https://api.openai.com/v1";
export const ENDPOINT = `${BASE}/responses`;
export const COUNT_ENDPOINT = `${BASE}/responses/input_tokens`;
const auth = (apiKey) => ({ authorization: `Bearer ${apiKey}` });
const SNAPSHOT = /^\d{4}-\d{2}-\d{2}$/;
/** True when a value holds a number other than zero anywhere inside it. */
const anyCount = (v, depth = 0) => (typeof v === "number" ? v !== 0 : v !== null && typeof v === "object" && (depth > 6 || Object.values(v).some((x) => anyCount(x, depth + 1))));

/** Free availability check for the runbook preflight: no model is called. */
export async function modelAvailable({ apiKey, model, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  const json = await requestJson({ method: "GET", url: `${BASE}/models/${encodeURIComponent(model)}`, headers: auth(apiKey), timeoutMs, fetchImpl });
  return json?.id === model;
}

export async function callOpenAI({ apiKey, model, system, user, maxOutputTokens, reservedMicro, timeoutMs, fetchImpl, beforeInference }) {
  if (!apiKey) throw refuse("no-key", "no API key configured");
  const countBody = JSON.stringify({ model, instructions: system, input: user });
  const body = JSON.stringify({ model, instructions: system, input: user, max_output_tokens: maxOutputTokens, store: false, tools: [], background: false, service_tier: "default" });
  const bytes = checkSize(countBody, body);

  let c;
  try { c = await requestJson({ url: COUNT_ENDPOINT, headers: auth(apiKey), body: countBody, timeoutMs, fetchImpl }); }
  catch (e) { throw countFailed(e.message, bytes); }
  if (c?.object !== "response.input_tokens") throw countFailed("unexpected count response", bytes);
  const counted = checkCount(c.input_tokens, { model, maxOutputTokens, reservedMicro, bytes });
  await lastLook(beforeInference, counted);

  let json;
  try { json = await requestJson({ url: ENDPOINT, headers: auth(apiKey), body, timeoutMs, fetchImpl }); }
  catch (e) { throw new AdapterError(e.message, true, { counted }); }
  const usage = json?.usage ?? null;
  const broken = (why) => new AdapterError(why, true, { counted, usage: distrusted(why) });
  const unusable = (why) => new AdapterError(why, true, { counted, usage });
  if (json?.object !== "response" || !Array.isArray(json.output)) throw broken("unexpected response shape");
  if (!sameModel(json.model, model, SNAPSHOT)) throw broken("answered by a different model");
  if (json.service_tier !== "default") throw broken("served by an unexpected service tier");
  if (json.background === true) throw broken("ran as a background request");
  if (Array.isArray(json.tools) && json.tools.length > 0) throw broken("tools were attached");
  if (anyCount(json.tool_usage)) throw broken("hosted tool usage reported");
  if (json.output.some((o) => o?.type !== "message" && o?.type !== "reasoning")) throw broken("unexpected output item");
  const over = usageProblem(model, usage, counted, maxOutputTokens);
  if (over) throw broken(over);
  if (json.status !== "completed" || json.incomplete_details != null || json.error != null) throw unusable(`incomplete answer (status ${String(json.status).slice(0, 30)})`);
  const text = json.output.filter((o) => o.type === "message").flatMap((o) => o.content ?? []).filter((c) => c?.type === "output_text").map((c) => String(c.text ?? "")).join("");
  return { text, usage, counted, requestId: String(json.id ?? "") };
}
