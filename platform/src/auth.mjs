// Bluesky login. Each app is its own confidential OAuth client, run by the
// platform (backend-for-frontend): the client ID is the app's own
// /_platform/oauth/client-metadata.json, so the consent screen names the app,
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
// a DID not on the app's allowlist is refused with nothing stored. The
// callback checks the DID that actually signed in against the allowlist
// again. It then reads, once, what only the player's token can read: mutes
// (getMutes) and the viewer's block state on each candidate moot
// (getProfiles, through the PDS to the AppView). Those go to refreshMoots
// and are never stored. The token is then signed out (revoked, and the
// oauth session item deleted), whatever happened: the platform keeps no
// Bluesky credential past the callback, and asks for no refresh token.
//
// The OAuth client is deps.oauth, built per request for the host's app:
//
//   deps.oauth.client({ app, metadata, key, stateStore, sessionStore, signal }) -> {
//     authorize(did, { scope, state }) -> authorization URL
//     callback(URLSearchParams) -> { did, state, session: { get(nsid, params, { signal }), signOut() } }
//   }
//   deps.handles.resolve(handle) -> did | null
//
// The whole callback has one deadline, CALLBACK_DEADLINE_MS. Its signal goes
// to the OAuth client (every fetch it makes until signOut), to each
// authenticated read and to each AppView read (bsky.get(nsid, params,
// { signal })), and is checked between steps. Past it the answer is 503 with
// no session written, and the token is still signed out. CloudFront waits up
// to 60 s for the platform origin (build.tf), so the player gets the 503.
//
// atprotoOAuth() and atprotoHandles() below are the real ones (handler.mjs);
// the tests use fakes.
import { randomBytes } from "node:crypto";
import { createSafeFetch } from "@atproto-labs/fetch-node";
import { AtprotoHandleResolverNode, NodeOAuthClient, requestLocalLock } from "@atproto/oauth-client-node";
import { SESSION_COOKIE, playerPk, sessionPk } from "./app.mjs";
import { candidateMoots, refreshMoots } from "./bsky.mjs";
import { sessionPointer } from "./erase.mjs";
import { failure } from "./http.mjs";
import { KEY_ALG, getOrCreateKey } from "./keys.mjs";
import { sessionStore, stateStore } from "./oauth-stores.mjs";
import { dataVersion } from "./store.mjs";

// Identity, plus read-only calls to two AppView methods through the PDS.
// Syntax: atproto permission spec (https://atproto.com/specs/permission),
// rpc:<lxm>?aud=<service DID>%23<service id>.
export const APPVIEW_SERVICE = "did:web:api.bsky.app#bsky_appview";
export const SCOPE = "atproto rpc:app.bsky.graph.getMutes?aud=did:web:api.bsky.app%23bsky_appview rpc:app.bsky.actor.getProfiles?aud=did:web:api.bsky.app%23bsky_appview";
export const SESSION_SECONDS = 7 * 86400;
export const ACCOUNT_SK = "account";
const AUTHED_CALLS = new Set(["app.bsky.graph.getMutes", "app.bsky.actor.getProfiles"]);
const PROFILES_PER_CALL = 25; // getProfiles' own limit
const PROFILE_CALLS_AT_ONCE = 4;
const MUTES_PAGE = 100;
const MUTES_MAX_PAGES = 20;
const TIMEOUT_MS = 5000;
const AUTHORIZE_TIMEOUT_MS = 10000;
// The OAuth client's own fetches (DID documents, server metadata, PAR, token, revocation, reads).
const OAUTH_FETCH_TIMEOUT_MS = 10000;
const SIGN_OUT_MS = 5000;
// One bound for the whole callback, under CloudFront's 60 s origin read timeout (build.tf).
export const CALLBACK_DEADLINE_MS = 50000;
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
    return unavailable();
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
    did = null;
  }
  if (!isDid(did)) return failure(400, "couldn't find that handle");
  // By DID, so a handle change or a lookalike makes no difference.
  if (!req.settings.allowlist.has(did)) return failure(403, "not invited");

  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return unavailable();
  }
  let url;
  try {
    url = String(await oauthClient(req, deps, key).authorize(did, { scope: SCOPE, state: JSON.stringify({ did, handle }) }));
  } catch {
    return failure(502, "bluesky unavailable");
  }
  if (!url.startsWith("https://")) return failure(502, "bluesky unavailable");
  return { status: 302, headers: { location: url } };
}

/** Every candidate's profile as the player sees it (viewer.muted, mutedByList, blockedBy, blocking, blockingByList), 25 a call. */
async function viewerProfiles(session, dids, signal) {
  const batches = [];
  for (let i = 0; i < dids.length; i += PROFILES_PER_CALL) batches.push(dids.slice(i, i + PROFILES_PER_CALL));
  const out = [];
  for (let i = 0; i < batches.length; i += PROFILE_CALLS_AT_ONCE) {
    signal.throwIfAborted();
    const answers = await Promise.all(batches.slice(i, i + PROFILE_CALLS_AT_ONCE).map((actors) => session.get("app.bsky.actor.getProfiles", { actors }, { signal })));
    for (const r of answers) {
      if (!Array.isArray(r?.profiles)) throw new Error("getProfiles answered without profiles");
      out.push(...r.profiles);
    }
  }
  return out;
}

/**
 * Every DID the player mutes directly, up to 20 pages of 100. More than that
 * throws (fail closed) rather than show a moot muted on a page never read.
 */
async function mutedDids(session, signal) {
  const out = [];
  let cursor;
  for (let i = 0; i < MUTES_MAX_PAGES; i++) {
    signal.throwIfAborted();
    const r = await session.get("app.bsky.graph.getMutes", { limit: MUTES_PAGE, ...(cursor ? { cursor } : {}) }, { signal });
    if (!Array.isArray(r?.mutes)) throw new Error("getMutes answered without mutes");
    for (const m of r.mutes) if (typeof m?.did === "string") out.push(m.did);
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!cursor || r.mutes.length === 0) return out;
  }
  throw new Error("more mutes than the page limit");
}

// The candidates the player's own view marks: muted directly or by a list, or blocked directly or by a list.
const viewerDids = (profiles, ...flags) =>
  profiles.filter((p) => typeof p?.did === "string" && flags.some((f) => p.viewer?.[f])).map((p) => p.did);

// The login's own record of who signed in: { did, handle } from login, if it is this DID.
function loginState(state, did) {
  try {
    const s = JSON.parse(state);
    return s?.did === did ? normalizeHandle(s.handle) : null;
  } catch {
    return null;
  }
}

async function callbackRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  if (!ready(deps)) return unavailable();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("callback deadline")), CALLBACK_DEADLINE_MS);
  try {
    return await callbackSteps(req, deps, deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function callbackSteps(req, deps, signal) {
  const { db, clock } = deps;
  // The AppView, bounded by the callback's deadline.
  const bsky = { get: (nsid, params) => deps.bsky.get(nsid, params, { signal }) };
  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return unavailable();
  }
  if (signal.aborted) return unavailable();
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query ?? {})) if (typeof v === "string") params.set(k, v);
  let signedIn;
  try {
    signedIn = await oauthClient(req, deps, key, signal).callback(params);
  } catch {
    if (signal.aborted) return unavailable();
    // Unknown or reused state, a refusal at Bluesky, a failed code exchange.
    return failure(400, "login failed");
  }
  const { did, session } = signedIn;
  try {
    if (!isDid(did) || !req.settings.allowlist.has(did)) return failure(403, "not invited");
    const cookie = randomBytes(32).toString("base64url");
    try {
      signal.throwIfAborted();
      if (uses(req, "bsky.moots")) {
        const ids = await candidateMoots(bsky, did);
        const profiles = await viewerProfiles(session, ids, signal);
        const muted = await mutedDids(session, signal);
        signal.throwIfAborted();
        await refreshMoots(deps, {
          app: req.app,
          did,
          candidates: ids,
          profiles,
          // getMutes has direct mutes only; each candidate's own view also has list mutes and list blocks.
          mutedDids: [...muted, ...viewerDids(profiles, "muted", "mutedByList")],
          blockedByDids: viewerDids(profiles, "blockedBy"),
          blockingDids: viewerDids(profiles, "blocking", "blockingByList"),
        });
      }
      // The player's own public profile: the AppView's handle is checked both ways.
      const own = (await bsky.get("app.bsky.actor.getProfiles", { actors: [did] }))?.profiles?.find((p) => p?.did === did);
      const viewHandle = normalizeHandle(own?.handle);
      const handle = viewHandle ?? loginState(signedIn.state, did);
      const now = clock.now();
      // Past the deadline CloudFront may have given up: write no session nobody holds.
      signal.throwIfAborted();
      await db.put({ pk: playerPk(req.app, did), sk: ACCOUNT_SK, did, handle, display_name: text(own?.displayName, 640), last_login: now });
      // The pointer first, so there is never a session DELETE /me can't find.
      await db.put(sessionPointer(req.app, did, cookie, now + SESSION_SECONDS));
      await db.put({ pk: sessionPk(cookie), sk: "session", app: req.app, did, handle, expires_at: now + SESSION_SECONDS });
    } catch {
      return unavailable();
    }
    return { status: 302, headers: { location: "/" }, cookies: [sessionCookie(cookie, SESSION_SECONDS)] };
  } finally {
    // Revoke the token and delete the oauth session, on every path.
    try {
      await session?.signOut();
    } catch {
      // Revocation is best effort; the stored session goes either way.
    }
    try {
      if (typeof did === "string") await sessionStore(db, clock, req.app).del(did);
    } catch {
      // Gone within 10 minutes by its TTL.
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
    return unavailable();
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
  return { status: 204, cookies: [sessionCookie("", 0)] };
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

/** One authenticated read, through the player's PDS to the AppView, bounded by a timeout, the caller's signal and a size limit. */
async function authedGet(session, nsid, params = {}, { signal } = {}) {
  if (!AUTHED_CALLS.has(nsid)) throw new Error("not an allowed authenticated call");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, String(one));
  }
  const res = await session.fetchHandler(`/xrpc/${nsid}?${qs}`, {
    method: "GET",
    headers: { accept: "application/json", "atproto-proxy": APPVIEW_SERVICE },
    redirect: "error",
    signal: signal ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PDS answered ${res.status}`);
  const body = await res.text();
  if (body.length > MAX_ANSWER_BYTES) throw new Error("answer too large");
  return JSON.parse(body);
}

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
              get: (nsid, p, opts) => authedGet(session, nsid, p, opts),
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
