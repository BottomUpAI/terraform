// The OAuth client's two stores (SimpleStore: get, set, del), on the Db. Both
// live 10 minutes at most: a login is started and finished in that time, and
// the oauth session is deleted (signOut) as soon as the callback is done.
//
//   pk oauth#state#<state>          sk app#<app>   { value, expires_at }
//   pk oauth#session#<app>#<did>    sk oauth       { value, expires_at }
//
// `value` is the client's record as JSON: PKCE verifier, DPoP private key and
// issuer for a state; DPoP key and token set for a session. The state's app is
// in its sort key, so one app's callback never finds another app's state.
// Nothing is written before the player is known to be invited.
export const OAUTH_TTL_SECONDS = 600;
const KEY_RE = /^[A-Za-z0-9._~:%-]{1,512}$/;

function store(db, clock, keyOf) {
  return {
    async get(key) {
      const k = keyOf(key);
      if (!k) return undefined;
      const item = await db.get(k.pk, k.sk);
      if (!item || typeof item.value !== "string") return undefined;
      return JSON.parse(item.value);
    },
    async set(key, value) {
      const k = keyOf(key);
      if (!k) throw new Error("bad oauth store key");
      await db.put({ pk: k.pk, sk: k.sk, value: JSON.stringify(value), expires_at: clock.now() + OAUTH_TTL_SECONDS });
    },
    async del(key) {
      const k = keyOf(key);
      if (k) await db.delete(k.pk, k.sk);
    },
  };
}

const valid = (key) => typeof key === "string" && KEY_RE.test(key);

/** Pending authorizations for one app, by OAuth state. */
export const stateStore = (db, clock, app) => store(db, clock, (key) => (valid(key) ? { pk: `oauth#state#${key}`, sk: `app#${app}` } : null));

/** Signed-in OAuth sessions for one app, by DID. */
export const sessionStore = (db, clock, app) => store(db, clock, (did) => (valid(did) ? { pk: `oauth#session#${app}#${did}`, sk: "oauth" } : null));
