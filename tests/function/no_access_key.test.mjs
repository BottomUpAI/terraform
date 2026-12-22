// The live-feed writer's key is minted by hand, so no access key may be
// declared in Terraform (it would be stored in state).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("no_access_key_in_state: no aws_iam_access_key resource in any .tf file", () => {
  const root = new URL("../../", import.meta.url);
  const files = readdirSync(root).filter((f) => f.endsWith(".tf"));
  assert.ok(files.includes("live_feed_writer.tf"));
  for (const f of files) {
    const src = readFileSync(new URL(f, root), "utf8");
    assert.doesNotMatch(src, /resource\s+"aws_iam_access_key"/, f);
  }
});
