// Shared stub answers and a counting transport for adapter and agent tests.
export const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) });
export const A_OK = { id: "msg_1", type: "message", model: "claude-sonnet-5-5", content: [{ type: "text", text: "PATCH" }], stop_reason: "end_turn", usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
export const O_OK = { id: "resp_1", object: "response", status: "completed", model: "gpt-6.1-sol", service_tier: "default", background: false, tools: [], output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "{}" }] }], usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 64 }, total_tokens: 1020 } };
/** Counting transport: answers from a queue and records every request. */
export const transport = (...queue) => { const seen = []; const f = async (url, init) => { seen.push({ url, init }); const next = queue.shift(); if (next instanceof Error) throw next; return next; }; f.seen = seen; return f; };
