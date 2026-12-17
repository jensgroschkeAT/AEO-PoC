// Development agent: one Messages API request. No tools, no agent loop, no
// shell, no network access for the model. The answer is text and nothing else.
// Standard tier only, default geography, no fast mode, no batch.
// Contract as documented on 2026-12-17 (sources: PRICE_SOURCES in pricing.mjs):
//   count    POST /v1/messages/count_tokens -> { input_tokens }; documented as free and as an estimate
//   request  service_tier "standard_only" (never priority capacity); no inference_geo (default: global)
//   request  no `thinking` and no `speed` parameter. The model may still think (adaptive thinking is
//            its default); thinking tokens count toward max_tokens and are billed as output tokens
//   answer   model is the requested id (the docs list no dated snapshot; one would be accepted),
//            usage.service_tier, when present, must be "standard"; usage.speed, when present, must
//            be "standard" ("fast" is billed at a multiple); usage.output_tokens_details.thinking_tokens
//            is a breakdown of output_tokens and is never added to them (see pricing.mjs)

import { requestJson, AdapterError } from "./http.mjs";
import { checkCount, checkSize, countFailed, distrusted, lastLook, refuse, sameModel, usageProblem } from "./contract.mjs";

const BASE = "https://api.anthropic.com/v1";
export const ENDPOINT = `${BASE}/messages`;
export const COUNT_ENDPOINT = `${BASE}/messages/count_tokens`;
const auth = (apiKey) => ({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" });
const COMPLETE = ["end_turn", "stop_sequence"];
const SNAPSHOT = /^\d{8}$/;

/** Free availability check for the runbook preflight: no model is called. */
export async function modelAvailable({ apiKey, model, timeoutMs, fetchImpl }) {
  if (!apiKey) throw new AdapterError("no API key configured", false);
  const json = await requestJson({ method: "GET", url: `${BASE}/models/${encodeURIComponent(model)}`, headers: auth(apiKey), timeoutMs, fetchImpl });
  return json?.id === model;
}

export async function callAnthropic({ apiKey, model, system, user, maxOutputTokens, reservedMicro, timeoutMs, fetchImpl, beforeInference }) {
  if (!apiKey) throw refuse("no-key", "no API key configured");
  const messages = [{ role: "user", content: user }];
  const countBody = JSON.stringify({ model, system, messages });
  const body = JSON.stringify({ model, max_tokens: maxOutputTokens, system, messages, service_tier: "standard_only" });
  const bytes = checkSize(countBody, body);

  let c;
  try { c = await requestJson({ url: COUNT_ENDPOINT, headers: auth(apiKey), body: countBody, timeoutMs, fetchImpl }); }
  catch (e) { throw countFailed(e.message, bytes); }
  const counted = checkCount(c?.input_tokens, { model, maxOutputTokens, reservedMicro, bytes });
  await lastLook(beforeInference, counted);

  let json;
  try { json = await requestJson({ url: ENDPOINT, headers: auth(apiKey), body, timeoutMs, fetchImpl }); }
  catch (e) { throw new AdapterError(e.message, true, { counted }); }
  const usage = json?.usage ?? null;
  // Contract broken: sent, and the usage must not be priced at standard rates.
  const broken = (why) => new AdapterError(why, true, { counted, usage: distrusted(why) });
  // Contract kept, but no usable answer: the real usage is booked.
  const unusable = (why) => new AdapterError(why, true, { counted, usage });
  if (json?.type !== "message" || !Array.isArray(json.content)) throw broken("unexpected response shape");
  if (!sameModel(json.model, model, SNAPSHOT)) throw broken("answered by a different model");
  if (usage?.service_tier != null && usage.service_tier !== "standard") throw broken("served by an unexpected service tier");
  if (usage?.inference_geo != null && !["global", "not_available"].includes(usage.inference_geo)) throw broken("served in an unexpected region");
  if (usage?.speed != null && usage.speed !== "standard") throw broken("served at an unexpected speed");
  if (json.content.some((b) => b?.type !== "text" && b?.type !== "thinking" && b?.type !== "redacted_thinking")) throw broken("unexpected content block");
  const over = usageProblem(model, usage, counted, maxOutputTokens);
  if (over) throw broken(over);
  if (!COMPLETE.includes(json.stop_reason)) throw unusable(`incomplete answer (stop_reason ${String(json.stop_reason).slice(0, 30)})`);
  const text = json.content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
  return { text, usage, counted, requestId: String(json.id ?? "") };
}
