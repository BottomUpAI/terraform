// The live data cache on the platform's Db interface (src/db.mjs): rows, locks,
// the upstream budget and the variant cap. Table `apps-data-cache`; keys as in
// the design contract. Used by the fetcher (read/write) and the gate (read,
// member_at, locks). Nothing here talks to DynamoDB directly.

export const MAX_ROW_JSON = 100_000; // a row's `data` string stays well under DynamoDB's 400 KB item limit
export const LOCK_SECONDS = 10;
export const PLATFORM_PER_MINUTE = 6;
export const NON_MEMBER_CEILING = 3; // non-member fetches only while the count is below this: 3 of the 6 are reserved
export const SOURCE_PER_MINUTE = 2;
export const MEMBER_MARK_SECONDS = 60; // member_at is rewritten at most this often per row
const ROW_EXTRA_SECONDS = 3600;

export const rowPk = (source) => `data#${source}`;
export const rowSk = (canonical) => `row#${canonical}`;
export const lockPk = "data#lock";
export const lockSk = (source, canonical) => `${source}#${canonical}`;
export const budgetPk = "data#budget";
export const minuteOf = (clock) => Math.floor(clock.now() / 60);

/** The live row, or null (Db hides expired items). A row with no `data` is a failure marker: no value yet. */
export async function readRow(db, source, canonical) {
  return db.get(rowPk(source), rowSk(canonical));
}

/** The row's stored JSON string, parsed (a plain object tree); null when absent or unreadable. */
export function rowData(row) {
  if (!row || typeof row.data !== "string") return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

/** Seconds since the row's fetch started; null when it has no fetch time. */
export function ageOf(row, now) {
  if (!row || !Number.isFinite(row.fetched_at)) return null;
  return Math.max(0, now - row.fetched_at);
}

/** expires_at for a row: a little past its stale window so age_s stays true for ok:false. */
export function rowExpiry(fetchedAt, maxStaleS) {
  return fetchedAt + maxStaleS + ROW_EXTRA_SECONDS;
}

/**
 * Replace the row with a good result. `data` is any JSON value; it is stored as a string. Returns false (and
 * writes nothing) when the string would reach MAX_ROW_JSON. Never called with a failed result.
 */
export async function writeRow(db, source, canonical, { data, fetched_at, expires_at, member_at }) {
  const json = JSON.stringify(data);
  if (typeof json !== "string" || json.length >= MAX_ROW_JSON) return false;
  const item = { pk: rowPk(source), sk: rowSk(canonical), data: json, fetched_at, fails: 0, next_try_at: 0, expires_at };
  if (Number.isFinite(member_at)) item.member_at = member_at;
  await db.put(item);
  return true;
}

/**
 * Record a failed attempt without touching the last good data: sets fails, next_try_at and expires_at on the row if it
 * is stored, else stores a marker row (no data) so the back-off holds even before the first success. expires_at is
 * always written: a row that is stored but already past its expires_at (TTL deletes lazily, and every read hides it)
 * must become visible again with its back-off, or the failure would be recorded on a row nobody can see. The caller
 * passes max(the row's own expires_at, next_try_at + 1 h), so a live row's expiry is never shortened.
 */
export async function writeFailure(db, source, canonical, { fails, next_try_at, expires_at }) {
  const done = await db.addWithCaps([{ pk: rowPk(source), sk: rowSk(canonical), exists: true, set: { fails, next_try_at, expires_at } }]);
  if (done) return;
  await db.put({ pk: rowPk(source), sk: rowSk(canonical), fails, next_try_at, expires_at }, { ifAbsent: true });
}

/**
 * Stamp member_at (a row read by an app that uses login) at most once a minute per row, and only on a row that
 * exists (a conditional update never makes one). Pass the row you already read to save the read. Returns true
 * when it wrote.
 */
export async function markMember(db, clock, source, canonical, row) {
  const now = clock.now();
  const cur = row === undefined ? await readRow(db, source, canonical) : row;
  if (!cur) return false;
  if (Number.isFinite(cur.member_at) && now - cur.member_at < MEMBER_MARK_SECONDS) return false;
  return db.addWithCaps([{ pk: rowPk(source), sk: rowSk(canonical), exists: true, set: { member_at: now } }]);
}

/** Take the refresh lock for a row (10 s). True for exactly one of any number of racers. */
export async function takeLock(db, clock, source, canonical) {
  return db.put({ pk: lockPk, sk: lockSk(source, canonical), expires_at: clock.now() + LOCK_SECONDS }, { ifAbsent: true });
}

export async function freeLock(db, source, canonical) {
  await db.delete(lockPk, lockSk(source, canonical));
}

/**
 * One upstream fetch token, all or nothing over both counters (a refused source cap does not spend a platform
 * token): 6 a minute for the platform, 2 a minute for a source. A non-member may only take while the platform
 * count stays within 3, so 3 are always left for rows that members read.
 */
export async function takeFetchToken(db, clock, { source, member }) {
  const minute = minuteOf(clock);
  const expires_at = (minute + 2) * 60;
  return db.addWithCaps([
    { pk: budgetPk, sk: `all#${minute}`, add: { n: 1 }, caps: { n: member === true ? PLATFORM_PER_MINUTE : NON_MEMBER_CEILING }, set: { expires_at } },
    { pk: budgetPk, sk: `src#${source}#${minute}`, add: { n: 1 }, caps: { n: SOURCE_PER_MINUTE }, set: { expires_at } },
  ]);
}

/** May this variant be fetched? Yes when its row exists, or when fewer than `max` rows are live for the source. */
export async function variantRoom(db, source, canonical, max) {
  if (await readRow(db, source, canonical)) return true;
  const rows = await db.query(rowPk(source), { skPrefix: "row#", limit: max });
  return rows.length < max;
}
