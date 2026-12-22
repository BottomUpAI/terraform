// Each app's OAuth client signing key: one ES256 key per app, kept as a
// private JWK in SSM (SecureString) at KEYS_PREFIX + <app>. The key is made
// on first use. Two Lambdas making it at once both generate a key, but SSM
// takes only the first PutParameter (Overwrite: false); the other gets
// ParameterAlreadyExists, reads the stored key and uses that, so every caller
// ends up with the same key.
//
// ssm.getParameter(name) -> string (throws ParameterNotFound) and
// ssm.putParameter(name, value, { overwrite }) (throws ParameterAlreadyExists)
// are the adapters handler.mjs builds over the SDK.
import { randomBytes } from "node:crypto";
import { JoseKey } from "@atproto/jwk-jose";

export const KEY_ALG = "ES256";

// The parsed key, per SSM client (one per warm Lambda), by parameter name.
const cache = new WeakMap();

const isNotFound = (err) => err?.name === "ParameterNotFound";
const isAlreadyThere = (err) => err?.name === "ParameterAlreadyExists";

async function parse(raw) {
  const jwk = JSON.parse(raw);
  if (typeof jwk !== "object" || jwk === null || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string" || typeof jwk.kid !== "string") {
    throw new Error("stored key has the wrong shape");
  }
  const key = await JoseKey.fromJWK(jwk);
  if (!key.isPrivate || !key.algorithms.includes(KEY_ALG)) throw new Error("stored key can't sign ES256");
  return key;
}

async function read(ssm, name) {
  try {
    return await parse(await ssm.getParameter(name));
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** The app's signing key (a private JoseKey), made and stored on first use. Throws when SSM fails or the stored key is bad. */
export async function getOrCreateKey(ssm, name) {
  if (typeof name !== "string" || !name.startsWith("/")) throw new Error("no key parameter");
  let byName = cache.get(ssm);
  if (!byName) cache.set(ssm, (byName = new Map()));
  const hit = byName.get(name);
  if (hit) return hit;

  let key = await read(ssm, name);
  if (!key) {
    // Pinned to ES256 signing, so its public half says so in the JWKS.
    const fresh = await JoseKey.generate([KEY_ALG], randomBytes(12).toString("base64url"));
    const jwk = { ...fresh.privateJwk, alg: KEY_ALG, key_ops: ["sign"] };
    const made = await JoseKey.fromJWK(jwk);
    try {
      await ssm.putParameter(name, JSON.stringify(jwk), { overwrite: false });
      key = made;
    } catch (err) {
      if (!isAlreadyThere(err)) throw err;
      key = await read(ssm, name);
      if (!key) throw new Error("key vanished after a race");
    }
  }
  byName.set(name, key);
  return key;
}
