// OpenAI, over fetch (no SDK). Two calls are allowed, and nothing else:
//
//   openai.post("responses", body, key)           -> parsed JSON   (text and vision)
//   openai.post("images/generations", body, key)  -> parsed JSON
//
// It throws on a call not in CALLS, an empty key, a non-2xx answer, a
// timeout, an answer over the size limit or one that isn't JSON. An error
// never carries the answer's text, so nothing OpenAI echoes back (prompts
// included) can reach a log. Redirects are refused. handler.mjs builds the
// real one with openaiApi(); tests use a fake with the same post().
//
// The key is the apps project's own, read from SSM (OPENAI_KEY_PARAM) on each
// use by openaiKey(); "unset", missing or unreadable means AI is off.
import { readCapped } from "./http.mjs";

export const OPENAI_BASE = "https://api.openai.com/v1/";
// Per call: how long to wait. The Lambda's timeout is 300 s, and one job
// makes at most an avatar read, one text call and one image call.
const CALLS = new Map([
  ["responses", 60_000],
  ["images/generations", 180_000],
]);
// A medium 1536x1024 PNG is a few MB, and base64 adds a third.
const MAX_ANSWER_BYTES = 24 * 1024 * 1024;

export function openaiApi({ fetch = globalThis.fetch, base = OPENAI_BASE, maxBytes = MAX_ANSWER_BYTES } = {}) {
  return {
    async post(path, body, key) {
      const timeoutMs = CALLS.get(path);
      if (!timeoutMs) throw new Error("not an allowed OpenAI call");
      if (typeof key !== "string" || key === "") throw new Error("no OpenAI key");
      const res = await fetch(new URL(path, base), {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`OpenAI answered ${res.status}`);
      }
      const raw = await readCapped(res, maxBytes);
      try {
        return JSON.parse(raw.toString("utf8"));
      } catch {
        throw new Error("OpenAI answer is not JSON");
      }
    },
  };
}

/** The OpenAI key, or null when AI is off: the parameter is "unset", empty, missing or unreadable. */
export async function openaiKey(ssm, param) {
  if (!param) return null;
  try {
    const v = await ssm.getParameter(param);
    const key = typeof v === "string" ? v.trim() : "";
    return key === "" || key === "unset" ? null : key;
  } catch {
    return null;
  }
}

/** The text of a completed Responses answer (its output_text parts, joined), or null. */
export function outputText(res) {
  if (res?.status !== "completed" || !Array.isArray(res.output)) return null;
  const parts = [];
  for (const item of res.output) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const c of item.content) if (c?.type === "output_text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.length ? parts.join("") : null;
}

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

/**
 * What a call cost in dollars, from the usage OpenAI reported: input tokens at
 * `inPrice` plus output tokens at `outPrice` (dollars per million tokens).
 * null when the usage is missing or malformed; the caller then keeps the reserve.
 */
export function usageUsd(usage, inPrice, outPrice) {
  if (!usage || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return null;
  return (usage.input_tokens * inPrice + usage.output_tokens * outPrice) / 1e6;
}
