// Fixed-window rate limits on the Db: one counter item per key per minute,
// gone two minutes later. addWithCaps adds and checks the cap in one step, so
// concurrent requests can't both take the last slot. A Db error throws, and
// the caller refuses the request.
import { createHmac } from "node:crypto";

export const PLAYER_PER_MINUTE = 120;
export const LOGIN_IP_PER_MINUTE = 10;

/** The counter partition for a key. The key is hashed with a secret, so a raw IP is never stored. */
export function rateKey(kind, value, secret) {
  return `rate#${kind}#${createHmac("sha256", secret).update(`${kind}\0${value}`).digest("hex")}`;
}

/** Counts one request against pk; false once this minute's count would pass the limit. */
export async function allow(db, clock, pk, limit) {
  const minute = Math.floor(clock.now() / 60);
  return db.addWithCaps([{ pk, sk: `minute#${minute}`, add: { n: 1 }, caps: { n: limit }, set: { expires_at: (minute + 2) * 60 } }]);
}
