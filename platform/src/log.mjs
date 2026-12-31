// One JSON line per event, with only these fields. Nothing a player wrote, no
// prompts, posts, handles, IPs or DIDs, ever reaches the logs. A caller may pass
// `did`; it is never written. What is written is `who`, a pseudonym for that day:
// an HMAC of the day and the DID under a key derived from the origin secret, which
// is only in SSM and in the Lambda's memory. Someone holding the logs and a public
// list of DIDs cannot recompute it, and the next day's `who` for the same player
// differs, so lines of one player link within a day (debugging) and not across days.
// No key (the secret could not be read): no `who`, nothing.
import { createHmac } from "node:crypto";

const FIELDS = ["at", "app", "who", "call", "status", "ms", "cost_usd", "outcome", "reason", "out_tokens", "reasoning_tokens", "rate_retries", "members", "added", "removed"];

// Why something failed: a code from this fixed table, never an error's own
// text (a library's message can carry handles, DIDs and URLs). Anything else
// is logged as "internal".
export const REASONS = new Set([
  "scope_refused", // the authorization server refused the scope
  "login_denied", // the player, or the server, said no at Bluesky
  "par_failed", // the pushed authorization request failed
  "token_failed", // the code exchange failed
  "resolve_failed", // the handle, DID document or server metadata didn't resolve
  "state_unknown", // a callback with a missing, unknown or reused state
  "state_mismatch", // a callback without the pre-login cookie that started it
  "callback_failed", // any other refusal inside the OAuth client's callback
  "key_failed", // the app's signing key couldn't be read or made
  "deadline", // the callback ran past its deadline
  "appview_failed", // a public AppView read failed
  "appview_malformed", // an AppView answer wasn't the expected shape
  "relationships_failed", // a public getRelationships read (blocks) failed
  "closeness_unavailable", // the player's own records couldn't all be read; the moot list kept the follows order, or what was read
  "store_failed", // a table or bucket write failed
  "store_busy", // the table was busy (a transaction conflict or throttling) and the write was tried again; as a failure, it stayed busy through every try
  "revoke_failed", // signing the token out failed (best effort)
  "avatar_unavailable", // a reference "avatar" job had no avatar the edit call takes (none, a GIF, or a failed read); it drew from the prompt alone
  "refused", // OpenAI refused a job's request on its content (a fixed error code); the job failed
  "ai_busy", // a run was turned away: as many AI jobs were running everywhere as the platform allows at once
  "text_truncated", // a text call's answer was cut at max_output_tokens (reasoning and answer used the limit), so it had no text
  "text_incomplete", // a text call's answer was incomplete for another reason
  "text_failed", // a text call's answer was failed or cancelled
  "text_empty", // a text call completed with no text in it
  "openai_rate_limited", // OpenAI answered 429
  "openai_unavailable", // OpenAI answered 5xx
  "openai_rejected", // OpenAI answered another error status (not a content refusal)
  "openai_timeout", // OpenAI did not answer in time
  "openai_unreachable", // the call to OpenAI failed before any answer
  "no_answer_image", // an image call answered without a usable image
  "audience_failed", // the audience refresh couldn't read every source; the last good list stays
  "audience_shrunk", // a source or the list shrank too far at once; the last good list stays
  "audience_growth", // a source added more people at once than allowed, or there was no list to compare with; held
  "audience_too_big", // the audience would pass its fixed size limit; held
  "internal",
]);

// --- live data service (data/src/*) additions: fields and fixed reasons ---
// the source id, a row's age in seconds, an upstream fetch's duration, and via: how data came to be on for the app ("listed": data_apps,
// "registry": data_registry), set only on an answer the manifest allowed
FIELDS.push("source", "age_s", "fetch_ms", "via");
for (const code of [
  "not_listed", // the source is not in the catalog (or the event is not a fetch request)
  "bad_params", // the parameters failed the source's rules
  "no_variant_room", // the source already has its maximum of live parameter combinations
  "too_soon", // inside the source's minimum interval or a failure's back-off
  "no_budget", // no upstream fetch token this minute (platform, member reserve or per-source cap)
  "address_refused", // the upstream resolved only to addresses outside the allowed set
  "dns_failed", // the upstream host did not resolve
  "connect_failed", // the connection or TLS failed
  "timeout", // the fetch passed its deadline
  "status", // the upstream answered a status other than 200
  "redirect", // the upstream answered a redirect (never followed)
  "type_refused", // the media type is not in the source's allow list
  "too_large", // the answer, or the trimmed row, passed its size cap
  "bad_json", // the answer was not JSON within the depth and node limits
  "no_match", // the answer matched none of the declared roots
  "lock_held", // another refresh of the same row is running
  "data_closed", // the gate: data is switched off (platform or app)
  "data_not_enabled", // the gate: the app may not use this source
  "data_bad_params", // the gate: the request's parameters were refused
  "data_limited", // the gate: a limiter or concurrency cap said busy
  "data_unavailable", // the gate: the cache or config could not be read
  "superseded", // the fetcher: a newer row for the same key landed while this fetch ran; this result was dropped
  "lock_stuck", // the fetcher: its lock could not be freed (it lapses by itself in 10 s); a fixed reason apart from store_failed
  "data_denied", // the gate: the app is in data_deny
  "registry_missing", // the gate: an app in data_apps has no registry entry (logged at most once a minute per app)
]) REASONS.add(code);
// --- end live data additions ---

let logKey = null;

/** Give the log the origin secret (or null to take it away); only a key derived from it is kept. */
export function setLogKey(secret) {
  logKey = typeof secret === "string" && secret !== "" ? createHmac("sha256", secret).update("log-pseudonym-v1").digest() : null;
}

function pseudonym(fields) {
  if (!logKey || typeof fields.did !== "string" || fields.did === "") return undefined;
  const day = (typeof fields.at === "string" ? fields.at : new Date().toISOString()).slice(0, 10);
  return createHmac("sha256", logKey).update(`${day}\0${fields.did}`).digest("hex").slice(0, 12);
}

// A DID that reached a field by some other road is blanked, whatever the field.
const DID_IN_TEXT = /did:[a-z0-9]+:[A-Za-z0-9._:%-]+/gi;

export function log(fields) {
  const out = {};
  for (const k of FIELDS) {
    const v = k === "who" ? (fields ? pseudonym(fields) : undefined) : fields && Object.hasOwn(fields, k) ? fields[k] : undefined;
    if (v !== undefined) out[k] = typeof v === "string" ? v.replace(DID_IN_TEXT, "[did]") : v;
  }
  if (out.reason !== undefined && !REASONS.has(out.reason)) out.reason = "internal";
  console.log(JSON.stringify(out));
}
