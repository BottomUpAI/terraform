import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_BURST, APP_PER_SECOND, GLOBAL_BURST, GLOBAL_PER_SECOND, createLimiter } from "../src/limiter.mjs";

test("the constants are the documented ones", () => {
  assert.deepEqual([GLOBAL_PER_SECOND, GLOBAL_BURST, APP_PER_SECOND], [40, 80, 20]);
  assert.ok(APP_BURST <= GLOBAL_BURST);
});

test("a burst is allowed, then refused; tokens come back at the rate", () => {
  let t = 0;
  const l = createLimiter({ nowMs: () => t });
  const take = (a) => l.take(a);
  let n = 0;
  while (take("a")) n++;
  assert.equal(n, APP_BURST);
  t += 1000;
  n = 0;
  while (take("a")) n++;
  assert.equal(n, APP_PER_SECOND, "20 a second sustained for one app");
});

test("the global bucket bounds many apps together; a refusal spends nothing from the other bucket", () => {
  let t = 0;
  const l = createLimiter({ nowMs: () => t });
  let n = 0;
  for (let i = 0; i < 1000; i++) if (l.take(`app-${i % 10}`)) n++;
  assert.equal(n, GLOBAL_BURST);
  t += 1000;
  n = 0;
  for (let i = 0; i < 1000; i++) if (l.take(`app-${i % 10}`)) n++;
  assert.equal(n, GLOBAL_PER_SECOND);
});

test("sustained rate over 60 s never exceeds rate*60 + burst", () => {
  let t = 0;
  const l = createLimiter({ nowMs: () => t });
  let ok = 0;
  for (let ms = 0; ms < 60_000; ms++) {
    t = ms;
    for (let k = 0; k < 3; k++) if (l.take(`app-${k}`)) ok++; // 3000 attempts a second across 3 apps
  }
  assert.ok(ok <= GLOBAL_PER_SECOND * 60 + GLOBAL_BURST, `${ok}`);
  assert.ok(ok >= GLOBAL_PER_SECOND * 59, `${ok}`);
});

test("made-up app names cannot grow memory without bound", () => {
  let t = 0;
  const l = createLimiter({ nowMs: () => t, globalRate: 1e9, globalBurst: 1e9 });
  for (let i = 0; i < 5000; i++) l.take(`app-${i}`);
  // past the cap new names share one bucket: it runs dry
  let n = 0;
  for (let i = 0; i < 100; i++) if (l.take(`fresh-${i}`)) n++;
  assert.ok(n <= APP_BURST);
});
