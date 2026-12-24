// The AI meter: three money levels and two daily counts, checked before every
// AI call, fail-closed.
//
// Levels (the lowest one wins): the month across all apps, the app's month and
// the player's UTC day. Counts: images and texts per player per UTC day
// (CEILINGS). Money is integer micro-dollars in every stored field and in all
// arithmetic; dollars become micro-dollars once (toMicro), rounding up, and a
// cap becomes micro-dollars rounding down.
//
// Items (pk / sk), fields `spent_micro`, `images`, `texts`:
//   meter#month#<YYYY-MM> / all            every app, expires 40 days after the month
//   meter#month#<YYYY-MM> / app#<name>     one app, the same TTL
//   app#<name>/player#<did> / meter#day#<YYYY-MM-DD>   expires 3 days after the day
//   meter#tripped / all                    a flag with no TTL, cleared only by hand
//
// reserve() is one addWithCaps over the three items, so it is all or nothing,
// and the store is the only authority on whether a call fits. addWithCaps says
// only "no", so after a refusal the player's day item is read once to name the
// reason: `count` when the kind's count is already at its ceiling, else
// `budget`. That read can race another call; it only words the refusal and
// never lets a call through. A meter that can't be read or written refuses
// (`unavailable`), as do caps from a config that couldn't be read (null).
// reserve(), settle() and remaining() never throw.
import { randomUUID } from "node:crypto";
import { CEILINGS, appSettings } from "./config.mjs";
import { playerPk } from "./app.mjs";
import { isBusy } from "./db.mjs";

// The builder's output-token proxy by image quality (the same figures).
export const RESERVE_OUTPUT_TOKENS = Object.freeze({ low: 2000, medium: 8000, high: 25000, xhigh: 50000, max: 100000 });
// A text call's image input, counted as this many input tokens.
export const TEXT_IMAGE_INPUT_TOKENS = 1500;
// An image call's input image (a recipe with reference "avatar": the moot's avatar
// at the edit endpoint), counted as this many input tokens at image_in. A deliberate
// over-estimate of one input image at the endpoint's default fidelity; the settle
// charges the usage OpenAI reports.
export const REFERENCE_IMAGE_INPUT_TOKENS = 8000;
// The typical calls remaining() divides by: a 1,000-byte image prompt at medium,
// and a 2,000-byte text prompt with the manifest's default 600 output tokens.
// At the apps.tf prices that is $0.245 an image (20 on a $5 day, the count
// ceiling) and $0.00065 a text call.
export const NOMINAL = Object.freeze({
  image: Object.freeze({ promptChars: 1000, quality: "medium" }),
  text: Object.freeze({ promptChars: 2000, maxTokens: 600 }),
});
export const TRIPPED_KEY = Object.freeze({ pk: "meter#tripped", sk: "all" });

const DAY_SECONDS = 86400;
const DAY_TTL_DAYS = 3;
const MONTH_TTL_DAYS = 40;
const COUNT_FIELD = { image: "images", text: "texts" };
const COUNT_CEILING = { image: CEILINGS.images_per_player_day, text: CEILINGS.texts_per_player_day };
const PRICE_KEYS = ["text_in", "text_out", "image_in", "image_out"];
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isAmount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
// Float products like 0.29 * 1e6 land a hair off an integer; that hair is noise.
const NOISE = 1e-6;

/** Dollars to integer micro-dollars, rounded up (a reserve or a charge is never under). */
export function toMicro(usd) {
  if (!isAmount(usd)) throw new TypeError("toMicro: dollars must be a finite number >= 0");
  return Math.max(0, Math.ceil(usd * 1e6 - NOISE));
}

// A cap in dollars to micro-dollars, rounded down (a cap is never over).
const capMicro = (usd) => Math.floor(usd * 1e6 + NOISE);

export const utcDay = (epochSeconds) => new Date(epochSeconds * 1000).toISOString().slice(0, 10);
export const utcMonth = (epochSeconds) => new Date(epochSeconds * 1000).toISOString().slice(0, 7);

// Epoch seconds when a day's or a month's items may go: well past the period.
function dayExpiry(day) {
  const m = DAY_RE.exec(day ?? "");
  if (!m) return null;
  const start = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (new Date(start).toISOString().slice(0, 10) !== day) return null;
  return start / 1000 + (1 + DAY_TTL_DAYS) * DAY_SECONDS;
}
function monthExpiry(month) {
  const m = MONTH_RE.exec(month ?? "");
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  return Date.UTC(+m[1], +m[2], 1) / 1000 + MONTH_TTL_DAYS * DAY_SECONDS;
}

// Every price must be above zero: a $0 price would reserve $0, and a $0 reserve fits under a $0 cap.
const isPrice = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const checkPrices = (p) => (isObject(p) && PRICE_KEYS.every((k) => isPrice(p[k])) ? p : null);

/** The PRICES env (JSON, dollars per million tokens), or null when it is missing or malformed. */
export function loadPrices(env = process.env) {
  try {
    const p = JSON.parse(env.PRICES);
    return checkPrices(p) ? Object.fromEntries(PRICE_KEYS.map((k) => [k, p[k]])) : null;
  } catch {
    return null;
  }
}

/**
 * The most a call can cost, in dollars. `promptChars` is the prompt's UTF-8
 * byte count, each byte counted as an input token.
 * image: bytes at the dearer input price + RESERVE_OUTPUT_TOKENS[quality] at image_out,
 * + `inputImages` (default 0) times REFERENCE_IMAGE_INPUT_TOKENS at image_in.
 * text: (bytes + 1500 for the image input) at text_in + maxTokens at text_out.
 * Throws TypeError on a bad kind, quality, count or prices.
 */
export function reserveUsd(kind, { promptChars, maxTokens, quality = "medium", inputImages = 0, prices } = {}) {
  if (!checkPrices(prices)) throw new TypeError("reserveUsd: prices need text_in, text_out, image_in, image_out");
  if (!Number.isSafeInteger(promptChars) || promptChars < 0) throw new TypeError("reserveUsd: promptChars must be an integer >= 0");
  // Tokens times dollars per million tokens is micro-dollars.
  let micro;
  if (kind === "image") {
    if (!Object.hasOwn(RESERVE_OUTPUT_TOKENS, quality)) throw new TypeError(`reserveUsd: unknown quality ${quality}`);
    if (!Number.isSafeInteger(inputImages) || inputImages < 0) throw new TypeError("reserveUsd: inputImages must be an integer >= 0");
    micro = promptChars * Math.max(prices.image_in, prices.text_in) + RESERVE_OUTPUT_TOKENS[quality] * prices.image_out +
      inputImages * REFERENCE_IMAGE_INPUT_TOKENS * prices.image_in;
  } else if (kind === "text") {
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new TypeError("reserveUsd: maxTokens must be an integer >= 1");
    micro = (promptChars + TEXT_IMAGE_INPUT_TOKENS) * prices.text_in + maxTokens * prices.text_out;
  } else {
    throw new TypeError(`reserveUsd: unknown kind ${kind}`);
  }
  return micro / 1e6;
}

// A config cap: absent is `absent`, anything but a number >= 0 is 0.
const cfgCap = (caps, key, absent) => (caps[key] === undefined ? absent : isAmount(caps[key]) ? caps[key] : 0);

/**
 * The caps in force, in dollars: each level is min(ceiling, config, manifest).
 * `appCfg` is appSettings(config, name) (or anything with a `caps` object of
 * month_usd?, app_month_usd, player_day_usd). null or undefined means the
 * config couldn't be read, and the answer is null, which reserve() refuses.
 * A config without an app or player cap gives that level 0; the month across
 * apps is the ceiling unless config lowers it. A manifest cap that is absent
 * leaves the level alone; one that isn't a number >= 0 makes it 0.
 */
export function effectiveCaps(appCfg, manifestCaps) {
  if (!isObject(appCfg)) return null;
  const c = isObject(appCfg.caps) ? appCfg.caps : {};
  const m = isObject(manifestCaps) ? manifestCaps : {};
  const man = (key) => (m[key] === undefined ? Infinity : isAmount(m[key]) ? m[key] : 0);
  return {
    month_usd: Math.min(CEILINGS.month_usd, cfgCap(c, "month_usd", CEILINGS.month_usd)),
    app_month_usd: Math.min(CEILINGS.app_month_usd, cfgCap(c, "app_month_usd", 0), man("ai_usd_per_app_month")),
    player_day_usd: Math.min(CEILINGS.player_day_usd, cfgCap(c, "player_day_usd", 0), man("ai_usd_per_player_day")),
  };
}

/** effectiveCaps for an app from the loaded config (null when unreadable) and its manifest's caps. */
export function capsFor(config, name, manifestCaps) {
  if (!isObject(config)) return null;
  try {
    return effectiveCaps(appSettings(config, name), manifestCaps);
  } catch {
    return null;
  }
}

function checkCaps(caps) {
  if (!isObject(caps) || !["month_usd", "app_month_usd", "player_day_usd"].every((k) => isAmount(caps[k]))) return null;
  return {
    all: capMicro(Math.min(caps.month_usd, CEILINGS.month_usd)),
    app: capMicro(Math.min(caps.app_month_usd, CEILINGS.app_month_usd)),
    player: capMicro(Math.min(caps.player_day_usd, CEILINGS.player_day_usd)),
  };
}

// The three items for one call, or null when an argument is malformed.
function meterKeys({ app, did, day, month }) {
  if (typeof app !== "string" || app === "" || typeof did !== "string" || did === "") return null;
  const dayTtl = dayExpiry(day);
  const monthTtl = monthExpiry(month);
  if (dayTtl === null || monthTtl === null) return null;
  return {
    all: { pk: `meter#month#${month}`, sk: "all", expires_at: monthTtl },
    app: { pk: `meter#month#${month}`, sk: `app#${app}`, expires_at: monthTtl },
    player: { pk: playerPk(app, did), sk: `meter#day#${day}`, expires_at: dayTtl },
  };
}

const UNAVAILABLE = Object.freeze({ ok: false, reason: "unavailable" });
// The table stayed busy through the db's retries: nothing was reserved, and trying again may work.
const BUSY = Object.freeze({ ok: false, reason: "busy" });

/**
 * Reserve `usd` (dollars; reserveUsd's figure) and one call of `kind` for
 * `did` in `app`. caps: effectiveCaps(...) in dollars; null refuses, and so
 * does a `usd` that isn't above zero.
 * -> { ok: true, id, reservation } | { ok: false, reason: "budget" | "count" | "tripped" | "unavailable" | "busy" }
 * Keep `reservation` and hand it to settle() once the call is over.
 */
export async function reserve(db, { app, did, kind, usd, caps, day, month } = {}) {
  const capsMicro = checkCaps(caps);
  const keys = meterKeys({ app, did, day, month });
  // A call always costs something, so a reserve of $0 (or less) is a mistake upstream, never a free pass.
  if (!capsMicro || !keys || !Object.hasOwn(COUNT_FIELD, kind) || !isAmount(usd) || !(usd > 0)) return UNAVAILABLE;
  // At least one micro-dollar, so a tiny amount can't round down to a free call.
  const micro = Math.max(1, toMicro(usd));
  const count = COUNT_FIELD[kind];
  const op = (k, cap, extra = {}) => ({
    pk: k.pk,
    sk: k.sk,
    add: { spent_micro: micro, ...extra.add },
    caps: { spent_micro: cap, ...extra.caps },
    set: { expires_at: k.expires_at },
  });
  try {
    if (await db.get(TRIPPED_KEY.pk, TRIPPED_KEY.sk)) return { ok: false, reason: "tripped" };
    const ok = await db.addWithCaps([
      op(keys.all, capsMicro.all),
      op(keys.app, capsMicro.app),
      op(keys.player, capsMicro.player, { add: { [count]: 1 }, caps: { [count]: COUNT_CEILING[kind] } }),
    ]);
    if (!ok) {
      const day = await db.get(keys.player.pk, keys.player.sk);
      return { ok: false, reason: (day?.[count] ?? 0) + 1 > COUNT_CEILING[kind] ? "count" : "budget" };
    }
  } catch (err) {
    return isBusy(err) ? BUSY : UNAVAILABLE;
  }
  const id = randomUUID();
  return { ok: true, id, reservation: { id, app, did, kind, day, month, reserved_micro: micro, keys, settled: false } };
}

/**
 * Replace a reservation with what the call cost: one addWithCaps over the same
 * three items, adding (actual - reserved) with no caps. `actualUsd` null (or
 * not a number >= 0) means the cost is unknown, and the reserve stays charged.
 * An actual over the reserve is charged in full and sets meter#tripped, in the
 * same write. A reservation settles once; later calls change nothing.
 * -> { ok: true, charged_micro, tripped } | { ok: false, error }
 * A failed write is not retried (it may have landed). It leaves the reserve
 * charged, and when the actual was over the reserve the flag is still put.
 */
export async function settle(db, reservation, actualUsd) {
  const r = reservation;
  if (!isObject(r) || !isObject(r.keys) || !Number.isSafeInteger(r.reserved_micro)) return { ok: false, error: "not a reservation" };
  if (r.settled) return { ok: false, error: "already settled" };
  r.settled = true;
  if (!isAmount(actualUsd)) return { ok: true, charged_micro: r.reserved_micro, tripped: false };
  const actual = toMicro(actualUsd);
  const delta = actual - r.reserved_micro;
  if (delta === 0) return { ok: true, charged_micro: actual, tripped: false };
  const tripped = delta > 0;
  const flag = { app: r.app, kind: r.kind, reserved_micro: r.reserved_micro, actual_micro: actual, reservation: r.id };
  const ops = [r.keys.all, r.keys.app, r.keys.player].map((k) => ({
    pk: k.pk,
    sk: k.sk,
    add: { spent_micro: delta },
    set: { expires_at: k.expires_at },
  }));
  if (tripped) ops.push({ ...TRIPPED_KEY, add: { trips: 1 }, set: flag });
  try {
    if (!(await db.addWithCaps(ops))) throw new Error("addWithCaps refused an uncapped settle");
    return { ok: true, charged_micro: actual, tripped };
  } catch (err) {
    if (tripped) {
      try {
        await db.put({ ...TRIPPED_KEY, trips: 1, ...flag });
      } catch {
        // Nothing more to do here; the caller logs the failed settle.
      }
    }
    return { ok: false, error: String(err?.name ?? err) };
  }
}

/**
 * Calls left today for the player, rounded down: for each kind, the lower of
 * its count left and the money left at the lowest level divided by a nominal
 * reserve (NOMINAL, priced with `prices`, by default the PRICES env).
 * Anything unreadable or a tripped meter gives { images: 0, texts: 0 }.
 */
export async function remaining(db, { app, did, caps, day, month, prices = loadPrices() } = {}) {
  const none = { images: 0, texts: 0 };
  const capsMicro = checkCaps(caps);
  const keys = meterKeys({ app, did, day, month });
  if (!capsMicro || !keys || !checkPrices(prices)) return none;
  try {
    if (await db.get(TRIPPED_KEY.pk, TRIPPED_KEY.sk)) return none;
    const [all, appItem, player] = await Promise.all([keys.all, keys.app, keys.player].map((k) => db.get(k.pk, k.sk)));
    const spent = (it) => it?.spent_micro ?? 0;
    const money = Math.max(0, Math.min(
      capsMicro.all - spent(all),
      capsMicro.app - spent(appItem),
      capsMicro.player - spent(player),
    ));
    const left = (kind) => {
      const nominal = toMicro(reserveUsd(kind, { ...NOMINAL[kind], prices }));
      const counts = COUNT_CEILING[kind] - (player?.[COUNT_FIELD[kind]] ?? 0);
      return Math.max(0, Math.min(counts, nominal > 0 ? Math.floor(money / nominal) : counts));
    };
    return { images: left("image"), texts: left("text") };
  } catch {
    return none;
  }
}
