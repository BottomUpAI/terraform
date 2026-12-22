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
//   deps.oauth.client({ app, metadata, key, stateStore, sessionStore }) -> {
//     authorize(did, { scope, state }) -> authorization URL
//     callback(URLSearchParams) -> { did, state, session: { get(nsid, params), signOut() } }
//   }
//   deps.handles.resolve(handle) -> did | null
//
// atprotoOAuth() and atprotoHandles() below are the real ones (handler.mjs);
// the tests use fakes.
import { randomBytes } from "node:crypto";
import { AtprotoHandleResolverNode, NodeOAuthClient, requestLocalLock } from "@atproto/oauth-client-node";
import { SESSION_COOKIE, playerPk, sessionPk } from "./app.mjs";
import { candidateMoots, refreshMoots } from "./bsky.mjs";
import { failure } from "./http.mjs";
import { KEY_ALG, getOrCreateKey } from "./keys.mjs";
import { sessionStore, stateStore } from "./oauth-stores.mjs";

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

function oauthClient(req, deps, key) {
  const { db, clock, env } = deps;
  return deps.oauth.client({
    app: req.app,
    metadata: clientMetadata(req.app, env.DOMAIN, req.manifest.title),
    key,
    stateStore: stateStore(db, clock, req.app),
    sessionStore: sessionStore(db, clock, req.app),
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

/** Every candidate's profile as the player sees it (viewer.muted, blockedBy, blocking), 25 a call. */
async function viewerProfiles(session, dids) {
  const batches = [];
  for (let i = 0; i < dids.length; i += PROFILES_PER_CALL) batches.push(dids.slice(i, i + PROFILES_PER_CALL));
  const out = [];
  for (let i = 0; i < batches.length; i += PROFILE_CALLS_AT_ONCE) {
    const answers = await Promise.all(batches.slice(i, i + PROFILE_CALLS_AT_ONCE).map((actors) => session.get("app.bsky.actor.getProfiles", { actors })));
    for (const r of answers) {
      if (!Array.isArray(r?.profiles)) throw new Error("getProfiles answered without profiles");
      out.push(...r.profiles);
    }
  }
  return out;
}

/** Every DID the player mutes, up to 20 pages of 100. */
async function mutedDids(session) {
  const out = [];
  let cursor;
  for (let i = 0; i < MUTES_MAX_PAGES; i++) {
    const r = await session.get("app.bsky.graph.getMutes", { limit: MUTES_PAGE, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(r?.mutes)) throw new Error("getMutes answered without mutes");
    for (const m of r.mutes) if (typeof m?.did === "string") out.push(m.did);
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!cursor || r.mutes.length === 0) break;
  }
  return out;
}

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
  const { db, clock, bsky } = deps;
  let key;
  try {
    key = await getOrCreateKey(deps.ssm, keyName(deps.env, req.app));
  } catch {
    return unavailable();
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query ?? {})) if (typeof v === "string") params.set(k, v);
  let signedIn;
  try {
    signedIn = await oauthClient(req, deps, key).callback(params);
  } catch {
    // Unknown or reused state, a refusal at Bluesky, a failed code exchange.
    return failure(400, "login failed");
  }
  const { did, session } = signedIn;
  try {
    if (!isDid(did) || !req.settings.allowlist.has(did)) return failure(403, "not invited");
    const cookie = randomBytes(32).toString("base64url");
    try {
      if (uses(req, "bsky.moots")) {
        const ids = await candidateMoots(bsky, did);
        const profiles = await viewerProfiles(session, ids);
        const muted = await mutedDids(session);
        await refreshMoots(deps, {
          app: req.app,
          did,
          candidates: ids,
          profiles,
          mutedDids: muted,
          blockedByDids: profiles.filter((p) => p?.viewer?.blockedBy).map((p) => p.did),
          blockingDids: profiles.filter((p) => p?.viewer?.blocking).map((p) => p.did),
        });
      }
      // The player's own public profile: the AppView's handle is checked both ways.
      const own = (await bsky.get("app.bsky.actor.getProfiles", { actors: [did] }))?.profiles?.find((p) => p?.did === did);
      const viewHandle = normalizeHandle(own?.handle);
      const handle = viewHandle ?? loginState(signedIn.state, did);
      const now = clock.now();
      await db.put({ pk: playerPk(req.app, did), sk: ACCOUNT_SK, did, handle, display_name: text(own?.displayName, 640), last_login: now });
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
  const account = await deps.db.get(req.player.pk, ACCOUNT_SK);
  return {
    status: 200,
    body: {
      did: req.player.did,
      handle: req.player.handle ?? account?.handle ?? null,
      display_name: typeof account?.display_name === "string" ? account.display_name : "",
      store_version: uses(req, "store") ? req.manifest.store_version : null,
      // Task 10's dataVersion(db, pk); 0 until the store lands.
      data_version: 0,
    },
  };
}

async function logoutRoute(req, deps) {
  if (!usesAuth(req)) return notFound();
  const cookie = req.cookies?.[SESSION_COOKIE];
  if (typeof cookie === "string" && cookie !== "" && cookie.length <= 512) {
    const s = await deps.db.get(sessionPk(cookie), "session");
    if (s && s.app === req.app) await deps.db.delete(sessionPk(cookie), "session");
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

/** One authenticated read, through the player's PDS to the AppView, bounded by a timeout and a size limit. */
async function authedGet(session, nsid, params = {}) {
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
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PDS answered ${res.status}`);
  const body = await res.text();
  if (body.length > MAX_ANSWER_BYTES) throw new Error("answer too large");
  return JSON.parse(body);
}

/** deps.oauth over @atproto/oauth-client-node: a confidential client per app, per request. */
export function atprotoOAuth() {
  return {
    client({ metadata, key, stateStore: states, sessionStore: sessions }) {
      const client = new NodeOAuthClient({
        clientMetadata: metadata,
        keyset: [key],
        stateStore: states,
        sessionStore: sessions,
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
              get: (nsid, p) => authedGet(session, nsid, p),
              signOut: () => session.signOut(),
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
