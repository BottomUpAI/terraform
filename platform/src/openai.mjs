// OpenAI, over fetch (no SDK). Three calls are allowed, and nothing else:
//
//   openai.post("responses", body, key)           -> parsed JSON   (text and vision)
//   openai.post("images/generations", body, key)  -> parsed JSON
//   openai.post("images/edits", body, key)        -> parsed JSON
//
// "responses" and "images/generations" send `body` as JSON. "images/edits"
// is multipart/form-data, built here from a fixed list of fields: model,
// prompt, size, quality, n, background (when asked) and output_format=png from `body`, and
// body.image ({ bytes, type }: PNG, JPEG or WebP, the types the endpoint
// takes) as `image[]` with its content type and a filename. Nothing else in
// `body` is sent (an edit has no `moderation` parameter).
//
// It throws on a call not in CALLS, an empty key, a non-2xx answer, a
// timeout, an answer over the size limit or one that isn't JSON. An error
// never carries the answer's text, so nothing OpenAI echoes back (prompts
// included) can reach a log. Redirects are refused. A refusal (a 400 whose
// JSON error.code is one of REFUSAL_CODES, read from that field only, never
// from the message) throws an error with `refused: true`: the call was
// answered and cost nothing, so ai.mjs fails the job with reason "refused"
// and charges only the calls before it. This holds for all three calls,
// responses too (a refused motif or themes step). handler.mjs builds the real one with
// openaiApi(); tests use a fake with the same post().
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
  ["images/edits", 180_000],
]);
// The error codes that mean OpenAI refused the request on its content.
export const REFUSAL_CODES = new Set(["moderation_blocked", "content_policy_violation"]);
// The most of an error answer read, to find its code.
const MAX_ERROR_BYTES = 64 * 1024;
// The input image types images/edits takes, and the filename each is sent as.
const EDIT_IMAGE_TYPES = new Map([
  ["image/png", "avatar.png"],
  ["image/jpeg", "avatar.jpg"],
  ["image/webp", "avatar.webp"],
]);
// A medium 1536x1024 PNG is a few MB, and base64 adds a third.
const MAX_ANSWER_BYTES = 24 * 1024 * 1024;

/** True for an input image type the edit call takes. */
export const editTakes = (type) => EDIT_IMAGE_TYPES.has(type);

/** The multipart body of an images/edits call (see the header). Throws on an image it can't send. */
export function editForm(body) {
  const img = body?.image;
  const filename = EDIT_IMAGE_TYPES.get(img?.type);
  if (!filename || !(img.bytes instanceof Uint8Array) || img.bytes.length === 0) throw new Error("not an image the edit call takes");
  const form = new FormData();
  for (const k of ["model", "prompt", "size", "quality", "n", "background"]) {
    if (body[k] !== undefined) form.append(k, String(body[k]));
  }
  form.append("output_format", "png");
  form.append("image[]", new Blob([img.bytes], { type: img.type }), filename);
  return form;
}

// The error code of an error answer, when it is a short lowercase word (never free text), else null. Never throws.
async function errorCode(res) {
  try {
    const raw = await readCapped(res, MAX_ERROR_BYTES);
    const code = JSON.parse(raw.toString("utf8"))?.error?.code;
    return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}
// A refusal is a 400 whose code is one of REFUSAL_CODES.
const refusalCode = async (res) => {
  const code = await errorCode(res);
  return code !== null && REFUSAL_CODES.has(code) ? code : null;
};

// The 429 codes that are a rate limit (wait and ask again). Billing and spend codes (credit_balance_exhausted,
// project_spend_limit_exceeded, insufficient_quota) are not: waiting does not help.
// https://developers.openai.com/api/docs/guides/rate-limits
const RATE_LIMIT_CODES = new Set(["rate_limit_exceeded", "slow_down"]);
// The longest wait a Retry-After is believed.
export const MAX_RETRY_AFTER_MS = 20_000;

// How long OpenAI asked to wait: retry-after-ms, else Retry-After in seconds (a number only), else null.
function retryAfterMs(headers) {
  const num = (name) => {
    const v = headers?.get?.(name);
    return typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null;
  };
  const ms = num("retry-after-ms");
  if (ms !== null) return Math.min(ms, MAX_RETRY_AFTER_MS);
  const sec = num("retry-after");
  return sec === null ? null : Math.min(sec * 1000, MAX_RETRY_AFTER_MS);
}

export function openaiApi({ fetch = globalThis.fetch, base = OPENAI_BASE, maxBytes = MAX_ANSWER_BYTES } = {}) {
  return {
    async post(path, body, key) {
      const timeoutMs = CALLS.get(path);
      if (!timeoutMs) throw new Error("not an allowed OpenAI call");
      if (typeof key !== "string" || key === "") throw new Error("no OpenAI key");
      const headers = { authorization: `Bearer ${key}`, accept: "application/json" };
      let payload;
      if (path === "images/edits") {
        // fetch sets the multipart content-type, with its boundary.
        payload = editForm(body);
      } else {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(new URL(path, base), {
          method: "POST",
          headers,
          body: payload,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // The error's own text is dropped (it can carry the URL); only the kind is kept.
        throw Object.assign(new Error("OpenAI did not answer"), { openai: true, timedOut: err?.name === "TimeoutError" || err?.name === "AbortError" });
      }
      if (!res.ok) {
        if (res.status === 400 && (await refusalCode(res))) {
          throw Object.assign(new Error("OpenAI refused the request"), { refused: true });
        }
        if (res.status === 429) {
          // A rate limit (not a spend or billing limit) that OpenAI did not mark x-should-retry: false can be tried again.
          const code = await errorCode(res);
          const retryable = code !== null && RATE_LIMIT_CODES.has(code) && res.headers?.get?.("x-should-retry") !== "false";
          throw Object.assign(new Error("OpenAI answered 429"), { status: 429, openai: true, retryable, retryAfterMs: retryable ? retryAfterMs(res.headers) : null });
        }
        await res.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`OpenAI answered ${res.status}`), { status: res.status, openai: true });
      }
      let raw;
      try {
        raw = await readCapped(res, maxBytes);
      } catch (err) {
        throw Object.assign(new Error("OpenAI answer could not be read"), { openai: true, timedOut: err?.name === "TimeoutError" || err?.name === "AbortError" });
      }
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

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

// Reasoning models spend max_output_tokens on hidden reasoning first, and OpenAI's
// documentation says the limit covers reasoning tokens and visible output together
// (https://developers.openai.com/api/docs/guides/reasoning): a limit hit during reasoning
// answers status "incomplete", incomplete_details.reason "max_output_tokens", and no text.
// So every text call sets reasoning.effort (default "none": a creature's lore or a sign needs
// no thinking, and gpt-6-luna takes "none") and gets room for reasoning on top of the
// recipe's max_tokens, which stays the limit on what the player sees.
export const DEFAULT_REASONING_EFFORT = "none";
// Extra output tokens per effort, over the recipe's max_tokens. The meter reserves them too.
export const REASONING_ROOM = Object.freeze({ none: 0, low: 2000, medium: 6000, high: 12000, xhigh: 25000, max: 25000 });

/** The effort in force: TEXT_REASONING_EFFORT when it names one we know, else the default. */
export function reasoningEffort(env = {}) {
  const v = typeof env.TEXT_REASONING_EFFORT === "string" ? env.TEXT_REASONING_EFFORT.trim().toLowerCase() : "";
  return Object.hasOwn(REASONING_ROOM, v) ? v : DEFAULT_REASONING_EFFORT;
}

/** For a text call whose answer may be at most `maxTokens`: { effort, maxOutput } (the limit to send and to reserve). */
export function textLimits(maxTokens, env = {}) {
  const effort = reasoningEffort(env);
  return { effort, maxOutput: maxTokens + REASONING_ROOM[effort] };
}

/**
 * Why a Responses answer has no usable text, as a code from log.mjs's REASONS (never the
 * answer's own text), and the token counts OpenAI reported (numbers only), or null.
 *   text_truncated: incomplete at max_output_tokens (reasoning and answer used the limit)
 *   text_incomplete: incomplete for another reason (a content filter)
 *   text_failed: the answer's status is failed or cancelled
 *   text_empty: completed with no output_text (a refusal, or an empty message)
 */
export function textFailure(res) {
  const reason = res?.status === "incomplete"
    ? (res.incomplete_details?.reason === "max_output_tokens" ? "text_truncated" : "text_incomplete")
    : res?.status === "failed" || res?.status === "cancelled" ? "text_failed" : "text_empty";
  const u = res?.usage;
  const out = isCount(u?.output_tokens) ? u.output_tokens : undefined;
  const reasoning = isCount(u?.output_tokens_details?.reasoning_tokens) ? u.output_tokens_details.reasoning_tokens : undefined;
  return Object.assign(new Error("no text in the answer"), { reason, tokens: { out, reasoning } });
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

/**
 * What a call cost in dollars, from the usage OpenAI reported: input tokens at
 * `inPrice` plus output tokens at `outPrice` (dollars per million tokens).
 * null when the usage is missing or malformed; the caller then keeps the reserve.
 */
export function usageUsd(usage, inPrice, outPrice) {
  if (!usage || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return null;
  return (usage.input_tokens * inPrice + usage.output_tokens * outPrice) / 1e6;
}
