// Bluesky login. Each app is its own confidential OAuth client, run by the
// platform (backend-for-frontend): the client ID is the app's own
// /_platform/oauth/client-metadata.json, so the sign-in screen names the app,
// and the app's ES256 signing key is in SSM (keys.mjs). The page never sees a
// token; it gets a session cookie and /v1/me.
//
//   GET  /_platform/oauth/client-metadata.json   the client's metadata
//   GET  /_platform/oauth/jwks.json              the public key only
//   GET  /_platform/v1/auth/login?handle=        302 to Bluesky, or 400 / 403 not invited
//   GET  /_platform/v1/auth/callback             302 / with the session cookie
//   GET  /_platform/v1/me                        { did, handle, display_name, store_version, data_version }
//   POST /_platform/v1/auth/logout               204, the session deleted
//
// A session is { pk: sessionPk(cookie), sk: "session", app, did, handle,
// expires_at }, and next to it, in the player's partition, a pointer
// { pk: playerPk(app, did), sk: sessionPk(cookie), expires_at } with the same
// 7 days, so DELETE /me (erase.mjs) can find every session the player has.
//
// Login resolves the handle to a DID (deps.handles) before anything else, and
// a DID not on the app's allowlist is refused with nothing stored. Login also
// sets a short-lived pre-login cookie (__Host-akmon_login, 10 minutes) whose
// value is a fresh random nonce, and carries the nonce's hash in the OAuth app
// state. With PAR the OAuth `state` isn't known until authorize returns, so
// the binding rides in the app state and is checked after client.callback
// returns: a callback whose browser doesn't hold the nonce is 400 with
// nothing written (login CSRF), and the token is still signed out. Every
// callback answer clears the pre-login cookie.
//
// The scope is `atproto` alone: the login proves who the player is and asks
// for no data permission. The token is used for nothing else. The callback
// checks the DID that actually signed in against the allowlist again; the
// moots and their blocks, either way, are read from the public AppView with
// no token (bsky.mjs: candidateMoots, blockedMoots), put closest first from
// the player's own public records (closeness.mjs, read meanwhile, never
// failing the login) and go to refreshMoots, and blocks are never stored. Mutes are private and never read. The token
// is then signed out (revoked, and the oauth session item deleted), whatever
// happened: the platform keeps no Bluesky credential past the callback, and
// asks for no refresh token.
//
// Every failure the routes catch is logged as a code from log.mjs's REASONS,
// derived from the error's class or the step that failed, never its text.
//
// The OAuth client is deps.oauth, built per request for the host's app:
//
//   deps.oauth.client({ app, metadata, key, stateStore, sessionStore, signal }) -> {
//     authorize(did, { scope, state }) -> authorization URL
//     callback(URLSearchParams) -> { did, state, session: { signOut() } }
//   }
//   deps.handles.resolve(handle) -> did | null
//
// The whole callback has one deadline, CALLBACK_DEADLINE_MS. Its signal goes
// to the OAuth client (every fetch it makes until signOut), to each
// AppView read (bsky.get(nsid, params, { signal })) and to the closeness
// reads (which also have their own 15 s, cut to leave 10 s of the deadline
// for the rest), and is checked between steps. Past it the answer is 503 with
// no session written, and the token is still signed out. CloudFront waits up
// to 60 s for the platform origin (build.tf), so the player gets the 503.
//
// atprotoOAuth() and atprotoHandles() below are the real ones (handler.mjs);
// the tests use fakes.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createSafeFetch } from "@atproto-labs/fetch-node";
import {
  AtprotoHandleResolverNode,
  NodeOAuthClient,
  OAuthCallbackError,
  OAuthResolverError,
  OAuthResponseError,
  requestLocalLock,
} from "@atproto/oauth-client-node";
import { SESSION_COOKIE, playerPk, sessionPk } from "./app.mjs";
import { blockedMoots, candidateMoots, refreshMoots, refreshOwn } from "./bsky.mjs";
import { CLOSENESS_BUDGET_MS, closeness } from "./closeness.mjs";
import { sessionPointer } from "./erase.mjs";
import { failure } from "./http.mjs";
import { KEY_ALG, getOrCreateKey } from "./keys.mjs";
import { REASONS, log } from "./log.mjs";
import { sessionStore, stateStore } from "./oauth-stores.mjs";
import { dataVersion } from "./store.mjs";

// Identity only: no data permission (everything else is public).
export const SCOPE = "atproto";
export const SESSION_SECONDS = 7 * 86400;
export const ACCOUNT_SK = "account";
// The pre-login cookie: a per-login nonce, for as long as the OAuth state lives.
export const LOGIN_COOKIE = "__Host-akmon_login";
export const LOGIN_COOKIE_SECONDS = 600;
const TIMEOUT_MS = 5000;
const AUTHORIZE_TIMEOUT_MS = 10000;
// The OAuth client's own fetches (DID documents, server metadata, PAR, token, revocation).
const OAUTH_FETCH_TIMEOUT_MS = 10000;
const SIGN_OUT_MS = 5000;
// One bound for the whole callback, under CloudFront's 60 s origin read timeout (build.tf).
export const CALLBACK_DEADLINE_MS = 50000;
// What closeness leaves of the deadline for the steps after it.
export const CLOSENESS_RESERVE_MS = 10000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

// atproto handle syntax, without the TLDs the spec says never resolve.
const HANDLE_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const BAD_TLDS = new Set(["alt", "arpa", "example", "internal", "invalid", "local", "localhost", "onion"]);
// The DID methods atproto accounts use.
const DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$/;

const isDid = (v) => typeof v === "string" && DID_RE.test(v);
const usesAuth = (req) => Array.isArray(req.manifest?.uses) && req.manifest.uses.includes("auth");
const uses = (req, what) => Array.isArray(req.manifest?.uses) && req.manifest.uses.includes(what);
const notFound = () => failure(404, "not found");

// What a player who isn't on the list is told. The same words for everyone who
// is refused (not on a list, or on a block list), so the answer says nothing about
// why; it names no one and says how to ask, and it contacts no one.
export const NOT_INVITED_MESSAGE =
  "This game is shared with people in the Simcluster community and a few friends of its maker, and your account isn't on the list yet. " +
  "If you'd like to play, ask whoever shared the link with you, or write to the maker on Bluesky and ask to be added. Nothing about you was kept, and nobody was told you tried.";

// The interview page (interview.mjs) is one person's: its refusal says so and nothing else.
export const PRIVATE_MESSAGE = "This page is private, and it isn't open to your account. Nothing about you was kept, and nobody was told you tried.";
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * 403 "not invited": a small kind page, or, for a caller that asks for JSON, the JSON error with
 * the same message for the app's own page to show.
 */
export function notInvited(req) {
  // Login and the callback are page navigations, and CloudFront forwards no Accept header, so a browser looks the same as a
  // fetch. The page is the default; a caller that explicitly asks for JSON (and not HTML) gets JSON.
  const accept = String(req.headers?.accept ?? "");
  const priv = req.app === "interview";
  if (/\bapplication\/json\b/i.test(accept) && !/\btext\/html\b/i.test(accept)) {
    return { status: 403, outcome: "login_refused", body: { error: "not invited", message: priv ? PRIVATE_MESSAGE : NOT_INVITED_MESSAGE } };
  }
  const title = escapeHtml(text(req.manifest?.title, 80) || "This game");
  if (priv) {
    return { status: 403, outcome: "login_refused", headers: { "content-type": "text/html; charset=utf-8" }, body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body><main><h1>Private</h1><p>${escapeHtml(PRIVATE_MESSAGE)}</p></main></body></html>` };
  }
  // No inline style: the platform's CSP is default-src 'none', so the browser's own styling it is.
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body><main><h1>${title} isn't open to your account yet</h1><p>${escapeHtml(NOT_INVITED_MESSAGE)}</p><p><a href="/">Back to the game</a></p></main></body></html>`;
  return { status: 403, outcome: "login_refused", headers: { "content-type": "text/html; charset=utf-8" }, body: page };
}
const unavailable = () => failure(503, "platform unavailable");
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** A typed handle as a canonical handle (lowercase, no leading @), or null when it isn't one. */
export function normalizeHandle(raw) {
  if (typeof raw !== "string") return null;
  const h = raw.trim().replace(/^@/, "").toLowerCase();
  if (h.length < 3 || h.length > 253 || !HANDLE_RE.test(h)) return null;
  if (BAD_TLDS.has(h.slice(h.lastIndexOf(".") + 1))) return null;
  return h;
}

const appOrigin = (app, domain) => `https://${app}.${domain}`;

/** The app's OAuth client metadata, served at its client ID. */
export function clientMetadata(app, domain, title) {
  const origin = appOrigin(app, domain);
  return {
    client_id: `${origin}/_platform/oauth/client-metadata.json`,
    client_name: title,
    client_uri: origin,
    redirect_uris: [`${origin}/_platform/v1/auth/callback`],
    scope: SCOPE,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: KEY_ALG,
    jwks_uri: `${origin}/_platform/oauth/jwks.json`,
    dpop_bound_access_tokens: true,
    application_type: "web",
  };
}

const sessionCookie = (value, maxAge) => `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
const loginCookie = (value, maxAge) => `${LOGIN_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
const nonceHash = (nonce) => createHash("sha256").update(nonce).digest("base64url");

// --- Reason codes (log.mjs REASONS) ------------------------------------------------

// An answer with the code the request log line carries (app.mjs).
const because = (res, reason) => ({ ...res, reason: REASONS.has(reason) ? reason : "internal" });

// An error that carries a reason code, keeping one it already has.
export function tagged(err, reason) {
  if (err && typeof err === "object" && REASONS.has(err.reason)) return err;
  return Object.assign(new Error(reason), { reason, cause: err });
}

// OAuth's own error codes (RFC 6749), which are protocol constants, not text.
const oauthCode = (code, otherwise) =>
  code === "invalid_scope" || code === "insufficient_scope" ? "scope_refused" : code === "access_denied" ? "login_denied" : otherwise;

/** The reason a failed authorize (identity resolution, then PAR) gives. */
export function authorizeReason(err) {
  if (REASONS.has(err?.reason)) return err.reason;
  if (err instanceof OAuthResponseError) return oauthCode(err.error, "par_failed");
  if (err instanceof OAuthResolverError) return "resolve_failed";
  return "par_failed";
}

/** The reason a failed client.callback gives. */
export function callbackReason(err) {
  if (REASONS.has(err?.reason)) return err.reason;
  if (err instanceof OAuthResponseError) return oauthCode(err.error, "token_failed");
  if (!(err instanceof OAuthCallbackError)) return "callback_failed";
  const code = err.params?.get?.("error");
  if (code) return oauthCode(code, "callback_failed");
  if (err.cause instanceof OAuthResponseError) return oauthCode(err.cause.error, "token_failed");
  if (err.cause instanceof OAuthResolverError) return "resolve_failed";
  // Missing, unknown or reused: the library passes no app state then.
  if (err.state === undefined) return "state_unknown";
  return "callback_failed";
}

function logReason(deps, req, reason) {
  log({ at: new Date(deps.clock.now() * 1000).toISOString(), app: req.app, call: "GET /_platform/v1/auth/callback", outcome: "error", reason });
}

function logClosenessFallback(deps, req) {
  log({ at: new Date(deps.clock.now() * 1000).toISOString(), app: req.app, call: "closeness", outcome: "fallback", reason: "closeness_unavailable" });
}

const keyName = (env, app) => `${env.KEYS_PREFIX}${app}`;
const ready = (deps) => Boolean(deps.oauth && deps.env?.DOMAIN && deps.env?.KEYS_PREFIX);

function oauthClient(req, deps, key, signal) {
  const { db, clock, env } = deps;
  return deps.oauth.client({
    app: req.app,
    metadata: clientMetadata(req.app, env.DOMAIN, req.manifest.title),
    key,
    stateStore: stateStore(db, clock, req.app),
    sessionStore: sessionStore(db, clock, req.app),
    ...(signal ? { signal } : {}),
  });
}

async function metadataRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  if (!deps.env?.DOMAIN) return unavailable();
  return { status: 200, body: clientMetadata(req.app, deps.env.DOMAIN, req.manifest.title) };
}

async function jwksRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  if (!deps.env?.KEYS_PREFIX) return unavailable();
  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return because(unavailable(), "key_failed");
  }
  const { kty, crv, x, y, kid, alg } = key.publicJwk;
  return { status: 200, body: { keys: [{ kty, crv, x, y, kid, alg, use: "sig" }] } };
}

async function loginRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  if (!ready(deps) || !deps.handles) return unavailable();
  const handle = normalizeHandle(req.query?.handle);
  if (!handle) return failure(400, "couldn't find that handle");
  let did = null;
  try {
    did = await deps.handles.resolve(handle);
  } catch {
    return because(failure(400, "couldn't find that handle"), "resolve_failed");
  }
  if (!isDid(did)) return failure(400, "couldn't find that handle");
  // By DID, so a handle change or a lookalike makes no difference.
  if (!req.settings.allowlist.has(did)) return notInvited(req);

  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return because(unavailable(), "key_failed");
  }
  // This login's nonce: the browser keeps it, the app state keeps its hash.
  const nonce = randomBytes(32).toString("base64url");
  let url;
  try {
    url = String(await oauthClient(req, deps, key).authorize(did, { scope: SCOPE, state: JSON.stringify({ did, handle, browser: nonceHash(nonce) }) }));
  } catch (err) {
    return because(failure(502, "bluesky unavailable"), authorizeReason(err));
  }
  if (!url.startsWith("https://")) return because(failure(502, "bluesky unavailable"), "par_failed");
  return { status: 302, headers: { location: url }, cookies: [loginCookie(nonce, LOGIN_COOKIE_SECONDS)] };
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// The app state login wrote: { did, handle, browser }, or null.
function appState(state) {
  try {
    const s = JSON.parse(state);
    return isObject(s) ? s : null;
  } catch {
    return null;
  }
}

// The login's own record of who signed in: the handle from login, if it is this DID.
function loginHandle(state, did) {
  const s = appState(state);
  return s?.did === did ? normalizeHandle(s.handle) : null;
}

// True when the pre-login cookie's nonce hashes to the one login put in the app state.
function sameBrowser(nonce, state) {
  const want = appState(state)?.browser;
  if (typeof nonce !== "string" || nonce === "" || nonce.length > 128 || typeof want !== "string") return false;
  const got = Buffer.from(nonceHash(nonce));
  const expected = Buffer.from(want);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// Every callback answer, whatever it is, clears the pre-login cookie.
async function callbackRoute(req, deps) {
  let res;
  try {
    res = await callbackAnswer(req, deps);
  } catch {
    res = because(failure(500, "internal error"), "internal");
  }
  return { ...res, cookies: [...(res.cookies ?? []), loginCookie("", 0)] };
}

async function callbackAnswer(req, deps) {
  if (!usesAuth(req)) return notFound();
  if (!ready(deps)) return unavailable();
  const deadline = new AbortController();
  const deadlineAt = Date.now() + CALLBACK_DEADLINE_MS;
  const timer = setTimeout(() => deadline.abort(new Error("callback deadline")), CALLBACK_DEADLINE_MS);
  try {
    return await callbackSteps(req, deps, deadline.signal, deadlineAt);
  } finally {
    clearTimeout(timer);
  }
}

async function callbackSteps(req, deps, signal, deadlineAt) {
  const { db, clock } = deps;
  // The AppView, bounded by the callback's deadline.
  const bsky = { get: (nsid, params) => deps.bsky.get(nsid, params, { signal }) };
  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return because(unavailable(), "key_failed");
  }
  if (signal.aborted) return because(unavailable(), "deadline");
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query ?? {})) if (typeof v === "string") params.set(k, v);
  let signedIn;
  try {
    signedIn = await oauthClient(req, deps, key, signal).callback(params);
  } catch (err) {
    if (signal.aborted) return because(unavailable(), "deadline");
    // Unknown or reused state, a refusal at Bluesky, a failed code exchange.
    return because(failure(400, "login failed"), callbackReason(err));
  }
  const { did, session } = signedIn;
  try {
    // The browser that brings the code must be the one that started this login
    // (a token exists by now, so this sits inside the try that signs it out).
    if (!sameBrowser(req.cookies?.[LOGIN_COOKIE], signedIn.state)) return because(failure(400, "login failed"), "state_mismatch");
    if (!isDid(did) || !req.settings.allowlist.has(did)) return notInvited(req);
    const cookie = randomBytes(32).toString("base64url");
    try {
      signal.throwIfAborted();
      if (uses(req, "bsky.moots")) {
        const found = await candidateMoots(bsky, did);
        // Closeness runs while the blocks are read, and is stopped if they
        // fail. Its budget is 15 s, cut so that CLOSENESS_RESERVE_MS of the
        // deadline is left for the rest; with less, it reads nothing. It
        // never throws, and never makes a login fail.
        const stop = new AbortController();
        const budgetMs = Math.min(CLOSENESS_BUDGET_MS, deadlineAt - Date.now() - CLOSENESS_RESERVE_MS);
        const wanted = Boolean(deps.repos) && found.ids.length > 0;
        const close =
          wanted && budgetMs > 0
            ? closeness(deps.repos, did, found, { now: clock.now(), signal: AbortSignal.any([signal, stop.signal]), budgetMs })
            : wanted
              ? Promise.resolve({ ...found, complete: false })
              : null;
        let blockedDids;
        try {
          // Blocks either way, directly or by a list, for every candidate: public, no token.
          blockedDids = await blockedMoots(bsky, did, found.ids, { signal });
        } catch (err) {
          stop.abort();
          throw err;
        }
        const order = close ? await close : found;
        signal.throwIfAborted();
        // One line, with no DID, handle, host or score; the order is the follows order then, or what was read.
        if (close && !order.complete) logClosenessFallback(deps, req);
        await refreshMoots(deps, {
          app: req.app,
          did,
          candidates: order.ids,
          truncated: found.truncated,
          profiles: order.profiles,
          blockedDids,
        }).catch((err) => {
          throw tagged(err, "store_failed");
        });
      }
      // The player's own public profile: the AppView's handle is checked both ways.
      let own;
      try {
        own = (await bsky.get("app.bsky.actor.getProfiles", { actors: [did] }))?.profiles?.find((p) => p?.did === did);
      } catch (err) {
        throw tagged(err, "appview_failed");
      }
      const viewHandle = normalizeHandle(own?.handle);
      const handle = viewHandle ?? loginHandle(signedIn.state, did);
      const now = clock.now();
      // Past the deadline CloudFront may have given up: write no session nobody holds.
      signal.throwIfAborted();
      try {
        await db.put({ pk: playerPk(req.app, did), sk: ACCOUNT_SK, did, handle, display_name: text(own?.displayName, 640), last_login: now });
        // The player's own picture for the ref "me", kept like the moot list (an app that uses bsky.moots).
        if (uses(req, "bsky.moots")) await refreshOwn(deps, { app: req.app, did, profile: own });
        // The pointer first, so there is never a session DELETE /me can't find.
        await db.put(sessionPointer(req.app, did, cookie, now + SESSION_SECONDS));
        await db.put({ pk: sessionPk(cookie), sk: "session", app: req.app, did, handle, expires_at: now + SESSION_SECONDS });
      } catch (err) {
        throw tagged(err, "store_failed");
      }
    } catch (err) {
      return because(unavailable(), signal.aborted ? "deadline" : REASONS.has(err?.reason) ? err.reason : "internal");
    }
    return { status: 302, outcome: "login_allowed", headers: { location: "/" }, cookies: [sessionCookie(cookie, SESSION_SECONDS)] };
  } finally {
    // Revoke the token and delete the oauth session, on every path.
    try {
      await session?.signOut();
    } catch {
      // Revocation is best effort; the stored session goes either way.
      logReason(deps, req, "revoke_failed");
    }
    try {
      if (typeof did === "string") await sessionStore(db, clock, req.app).del(did);
    } catch {
      // Gone within 10 minutes by its TTL.
      logReason(deps, req, "store_failed");
    }
  }
}

async function meRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  let account;
  let version;
  try {
    account = await deps.db.get(req.player.pk, ACCOUNT_SK);
    version = await dataVersion(deps, req.player.pk, req.manifest);
  } catch {
    return because(unavailable(), "store_failed");
  }
  return {
    status: 200,
    body: {
      did: req.player.did,
      handle: req.player.handle ?? account?.handle ?? null,
      display_name: typeof account?.display_name === "string" ? account.display_name : "",
      store_version: uses(req, "store") ? req.manifest.store_version : null,
      data_version: version,
    },
  };
}

async function logoutRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  const cookie = req.cookies?.[SESSION_COOKIE];
  if (typeof cookie === "string" && cookie !== "" && cookie.length <= 512) {
    const s = await deps.db.get(sessionPk(cookie), "session");
    if (s && s.app === req.app) {
      await deps.db.delete(sessionPk(cookie), "session");
      if (typeof s.did === "string" && s.did !== "") await deps.db.delete(playerPk(req.app, s.did), sessionPk(cookie));
    }
  }
  return { status: 204, headers: { "clear-site-data": '"cache"' }, cookies: [sessionCookie("", 0)] }; // the pictures the browser kept go too (Chromium, Firefox; Safari ignores it)
}

/** [method, pattern, fn, options] for each login call. */
export const authRoutes = [
  ["GET", "/_platform/oauth/client-metadata.json", metadataRoute, {}],
  ["GET", "/_platform/oauth/jwks.json", jwksRoute, {}],
  ["GET", "/_platform/v1/auth/login", loginRoute, {}],
  ["GET", "/_platform/v1/auth/callback", callbackRoute, {}],
  ["GET", "/_platform/v1/me", meRoute, { auth: true }],
  ["POST", "/_platform/v1/auth/logout", logoutRoute, { mutating: true }],
];

export function registerAuth(platform) {
  for (const [method, pattern, fn, opts] of authRoutes) platform.route(method, pattern, fn, opts);
}

// --- The real clients (handler.mjs) ------------------------------------------------

/**
 * The fetch the OAuth client uses: every URL it fetches comes from the
 * player's DID document or their servers' metadata, so it goes through the
 * library's SSRF guard (public unicast addresses only, every redirect hop
 * checked, a timeout and a size cap). Implicit redirects are allowed because
 * the client's DPoP requests are Request objects; the guard still checks each
 * hop.
 */
export function guardedFetch() {
  return createSafeFetch({
    ssrfProtection: true,
    allowImplicitRedirect: true,
    timeout: OAUTH_FETCH_TIMEOUT_MS,
    responseMaxSize: MAX_ANSWER_BYTES,
  });
}

// A fetch that also obeys the signal `bound()` returns at the time of the call.
export function boundFetch(fetch, bound) {
  return (input, init) => {
    const extra = bound();
    if (!extra) return fetch(input, init);
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return fetch(input, { ...init, signal: own ? AbortSignal.any([own, extra]) : extra });
  };
}

/** deps.oauth over @atproto/oauth-client-node: a confidential client per app, per request. */
export function atprotoOAuth({ fetch = guardedFetch() } = {}) {
  return {
    client({ metadata, key, stateStore: states, sessionStore: sessions, signal }) {
      // The callback's deadline until signOut, then signOut's own short bound,
      // so that the token is revoked even after a deadline has passed.
      let bound = signal;
      const client = new NodeOAuthClient({
        clientMetadata: metadata,
        keyset: [key],
        stateStore: states,
        sessionStore: sessions,
        fetch: boundFetch(fetch, () => bound),
        // One login is one request; nothing refreshes a token.
        requestLock: requestLocalLock,
      });
      return {
        async authorize(did, { scope, state }) {
          return (await client.authorize(did, { scope, state, signal: AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS) })).href;
        },
        async callback(params) {
          const { session, state } = await client.callback(params);
          return {
            did: session.did,
            state,
            session: {
              signOut: () => {
                bound = AbortSignal.timeout(SIGN_OUT_MS);
                return session.signOut();
              },
            },
          };
        },
      };
    },
  };
}

/** deps.handles: DNS TXT _atproto.<handle>, then https://<handle>/.well-known/atproto-did. */
export function atprotoHandles() {
  const resolver = new AtprotoHandleResolverNode();
  return {
    async resolve(handle) {
      return (await resolver.resolve(handle, { signal: AbortSignal.timeout(TIMEOUT_MS) })) ?? null;
    },
  };
}
