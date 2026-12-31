// Every key a picture is found by, and everything its recipe is hashed from, stays what it was before
// pictures were kept for good. A different key would repaint everybody's pictures, and each repaint costs money.
// The expected values were made by running this very code on the code before that change (fixed, made-up inputs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MOTIF_INSTRUCTION, SAFETY_RULES, THEMES_INSTRUCTION, genSk, sharedKeyFor } from "../src/ai.mjs";
import { playerPk, sharedPk } from "../src/app.mjs";
import { validateManifest } from "../src/manifest.mjs";
import { mediaDir, mediaKey, sharedMediaKey, sharedSk } from "../src/media.mjs";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const MOOT_DID = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const ID = "0123456789abcdef0123456789abcdef";
const h16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const manifest = validateManifest({
  platform: 1,
  title: "Probe",
  uses: ["auth", "bsky.moots", "ai"],
  recipes: {
    creature: { kind: "image", input: "moot", size: "1024x1024", template: "Paint {{moot.display_name}} {{moot.motifs}} {{params.mood}}", choices: { mood: ["calm", "restless"] } },
    portrait: { kind: "image", input: "moot", size: "1024x1024", template: "Portrait of {{moot.handle}}", shared: true, reference: "avatar", background: "transparent" },
    sign: { kind: "text", input: "none", max_tokens: 100, template: "Write a sign." },
  },
}, 1000).manifest.recipes;

test("recipe hashes are unchanged", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(manifest).map(([k, r]) => [k, r.template_hash])), {
    creature: "9a81ed2d657eecaf",
    portrait: "ae1394264d0dace4",
    sign: "6ab86cd84ac240bf",
  });
});

test("the prompts' fixed parts are unchanged", () => {
  assert.equal(h16(SAFETY_RULES), "c53e007183f69e08");
  assert.equal(h16(MOTIF_INSTRUCTION), "23050dac29e4539c");
  assert.equal(h16(THEMES_INSTRUCTION), "1ecea1158265cfb6");
});

test("partition, object and gen keys are unchanged", () => {
  assert.equal(playerPk("app-a", DID), "app#app-a/player#did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(sharedPk("app-a"), "app#app-a/shared");
  assert.equal(mediaDir("app-a", DID), "media/app-a/693c5d2d2f93d841/");
  assert.equal(mediaKey("app-a", DID, ID), "media/app-a/693c5d2d2f93d841/0123456789abcdef0123456789abcdef.png");
  assert.equal(sharedSk({ recipe: "portrait", recipeHash: "0123456789abcdef", did: MOOT_DID, cid: "bafkreiabc" }), "shared#portrait#0123456789abcdef#9a71cc1369cb0ae7#bafkreiabc");
  const moot = { did: MOOT_DID, avatar: `https://cdn.bsky.app/img/avatar/plain/${MOOT_DID}/bafkreiabc@jpeg` };
  const sk = sharedKeyFor("portrait", manifest.portrait, moot, { IMAGE_MODEL: "image-model-x", IMAGE_QUALITY: "medium" });
  assert.equal(sk, "shared#portrait#133051cca441ec88#9a71cc1369cb0ae7#bafkreiabc");
  assert.equal(sharedMediaKey("app-a", sk), "media/app-a/shared/88ae99dba2937e8d94c10d152c9ea469.png");
  assert.equal(genSk("creature", manifest.creature.template_hash, "refAAAA", { mood: "calm" }), "gen#creature#9a81ed2d657eecaf#refAAAA#37fe365c03d07939");
  assert.equal(genSk("sign", manifest.sign.template_hash, "-", {}), "gen#sign#6ab86cd84ac240bf#-#4f53cda18c2baa0c");
});
