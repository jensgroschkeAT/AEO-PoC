// One HTTP request, no retry. A single deadline covers connecting, headers and
// the complete body; the body is read with a size limit. Errors carry
// `requestSent`: false only when it is certain that nothing left the process.

export class AdapterError extends Error {
  constructor(message, requestSent, extra = {}) { super(message); this.requestSent = requestSent; Object.assign(this, extra); }
}

export const MAX_RESPONSE_BYTES = 2_000_000;

async function readLimited(res, maxBytes) {
  if (!res.body?.getReader) { // minimal fetch stand-ins in tests
    const text = typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
    if (Buffer.byteLength(text) > maxBytes) throw new Error("response too large");
    return text;
  }
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("response too large"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function requestJson({ method = "POST", url, headers, body, timeoutMs, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = globalThis.fetch }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new AdapterError("timeout required", false);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs); // stays armed until the body is complete
  try {
    let res, text;
    try {
      res = await fetchImpl(url, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body, signal: controller.signal, redirect: "error" });
      text = await readLimited(res, maxBytes);
    } catch (e) {
      const why = controller.signal.aborted ? "timeout, request aborted" : e?.message === "response too large" ? "response too large" : `transport error: ${e?.name ?? "unknown"}`;
      throw new AdapterError(why, true);
    }
    let json;
    try { json = JSON.parse(text); } catch { throw new AdapterError(`unreadable response (HTTP ${res.status})`, true); }
    if (!res.ok) throw new AdapterError(`provider refused the request (HTTP ${res.status}, ${String(json?.error?.type ?? json?.error?.code ?? "error").slice(0, 60)})`, true);
    return json;
  } finally {
    clearTimeout(timer);
  }
}
export const postJson = requestJson;
