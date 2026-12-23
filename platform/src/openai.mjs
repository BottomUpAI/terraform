// OpenAI, over fetch (no SDK). Three calls are allowed, and nothing else:
//
//   openai.post("responses", body, key)           -> parsed JSON   (text and vision)
//   openai.post("images/generations", body, key)  -> parsed JSON
//   openai.post("images/edits", body, key)        -> parsed JSON
//
// "responses" and "images/generations" send `body` as JSON. "images/edits"
// is multipart/form-data, built here from a fixed list of fields: model,
// prompt, size, quality, n and output_format=png from `body`, and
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
  for (const k of ["model", "prompt", "size", "quality", "n"]) {
    if (body[k] !== undefined) form.append(k, String(body[k]));
  }
  form.append("output_format", "png");
  form.append("image[]", new Blob([img.bytes], { type: img.type }), filename);
  return form;
}

// The error code of a 400 answer when it is a refusal, else null. Never throws.
async function refusalCode(res) {
  try {
    const raw = await readCapped(res, MAX_ERROR_BYTES);
    const code = JSON.parse(raw.toString("utf8"))?.error?.code;
    return typeof code === "string" && REFUSAL_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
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
      const res = await fetch(new URL(path, base), {
        method: "POST",
        headers,
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        if (res.status === 400 && (await refusalCode(res))) {
          throw Object.assign(new Error("OpenAI refused the request"), { refused: true });
        }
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
