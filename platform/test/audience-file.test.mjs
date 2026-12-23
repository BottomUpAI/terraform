// The reference reader's own cases (small-council, infra/simcluster/test_audience_reader.mjs), run on the port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseAudienceFile as parseAudience } from '../src/audience-file.mjs';

const ALPHA = 'abcdefghijklmnopqrstuvwxyz234567';
const did = (n) => {
  let s = '';
  for (let i = 0; i < 24; i++) { s = ALPHA[n % 32] + s; n = Math.floor(n / 32); }
  return 'did:plc:' + s;
};
const NOW = Date.UTC(2026, 11, 24, 9, 5, 11) / 1000;
const sha = (ds) => createHash('sha256').update(ds.join('\n'), 'utf8').digest('hex');

function file(over = {}, dids = [did(1), did(2), did(3)]) {
  const o = {
    v: 1, app: 'booth-six', generated_at: '2026-12-24T09:05:11Z', expires_at: '2026-12-31T09:05:11Z',
    source: 'simcluster', level: 'open', count: dids.length, sha256: sha(dids), dids, deny: [],
    ...over,
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return Buffer.from(JSON.stringify(o) + '\n');
}

test('accepts a valid file', () => {
  const r = parseAudience(file({ deny: [did(9)] }), 'booth-six', NOW);
  assert.deepEqual([...r.dids], [did(1), did(2), did(3)]);
  assert.deepEqual([...r.deny], [did(9)]);
  assert.equal(r.generatedAt, NOW);
  assert.equal(r.expiresAt, NOW + 7 * 86400);
});

test('empty list hashes the empty string', () => {
  const r = parseAudience(file({}, []), 'booth-six', NOW);
  assert.equal(r.dids.size, 0);
});

test('rejections', () => {
  const bad = {
    wrongV: file({ v: 2 }),
    stringV: file({ v: '1' }),
    wrongApp: file({ app: 'x-y' }),
    badHash: file({ sha256: '0'.repeat(64) }),
    count: file({ count: 4 }),
    expired: file({ expires_at: '2026-12-24T09:05:10Z' }),
    badTs: file({ generated_at: '2026-02-30T00:00:00Z' }),
    dup: file({ dids: [did(1), did(1), did(2)], count: 3, sha256: sha([did(1), did(1), did(2)]) }),
    unsorted: file({ dids: [did(2), did(1)], count: 2, sha256: sha([did(2), did(1)]) }),
    badDid: file({ dids: ['did:plc:BAD'], count: 1, sha256: sha(['did:plc:BAD']) }),
    badDeny: file({ deny: ['bob'] }),
    dupKey: Buffer.from(file().toString().replace('"v":1,', '"v":1,"v":1,')),
    notUtf8: Buffer.concat([file(), Buffer.from([0xff])]),
    bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file()]),
    oversize: file({ pad: 'x'.repeat(2 * 1024 * 1024) }),
    notObject: Buffer.from('[]'),
    trailing: Buffer.concat([file(), Buffer.from('{}')]),
    nan: Buffer.from(file().toString().replace('"deny":[]', '"deny":[],"x":NaN')),
  };
  for (const [name, buf] of Object.entries(bad)) assert.equal(parseAudience(buf, 'booth-six', NOW), null, name);
  assert.equal(parseAudience(file(), 'Bad App', NOW), null);
  assert.equal(parseAudience('string', 'booth-six', NOW), null);
});

test('expiry boundary and allowExpired', () => {
  const buf = file({ deny: [did(5)] });
  const exp = NOW + 7 * 86400;
  assert.ok(parseAudience(buf, 'booth-six', exp));
  assert.equal(parseAudience(buf, 'booth-six', exp + 1), null);
  const r = parseAudience(buf, 'booth-six', exp + 1, { allowExpired: true });
  assert.equal(r.expired, true);
  assert.deepEqual([...r.deny], [did(5)]);
});

test('unknown fields and optional fields are fine', () => {
  const r = parseAudience(file({ future: { a: [1, null, true] }, count: undefined, sha256: undefined, expires_at: undefined }), 'booth-six', NOW + 1e9);
  assert.equal(r.dids.size, 3);
  assert.equal(r.expiresAt, null);
});
