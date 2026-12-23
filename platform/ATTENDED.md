# Attended steps: raise the cap, add players, test the switches

Nothing here has been run. Each step is for a person at a terminal with the rights it names. `<app>` is the app's name (for Booth Six, the name in its `app.json`). `APPS_CONFIG` holds no secret of the OpenAI kind, but it lists who may play, so never paste it into a chat, issue or log.

## What changed first (the pull request)

The ceiling for `caps.ai_usd_per_app_month` is 45 (was 20) in `apps.tf` (the ceilings and the `apps_config` validation), in `src/config.mjs`, `src/manifest.mjs` and the built `dist/handler.mjs`. The platform month ($50, also OpenAI's own project limit) and the $5 player day are unchanged. A ceiling is only a ceiling: each app's real limit is the lowest of the ceiling, its `APPS_CONFIG` cap and its manifest (`app.json`) cap, so nothing spends more until the config says so.

## 1. Raise the app's month cap in the `APPS_CONFIG` secret

Do this **after** the pull request is merged and its apply has finished (the Apply run on `main` is green). Before that the validation still refuses 45 and the deployed Lambda still clamps to 20.

1. Get the current value. GitHub never shows a secret again, so start from the copy you keep. If there is none, rebuild it from what is live (needs AWS read on `/apps/*`):

   ```sh
   umask 077; cfg="$(mktemp)"
   aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
     --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"
   ```

   (`ceilings` is added by Terraform and must not be in the secret.)
2. Edit the one number, and check it parses and fits (this prints no player data):

   ```sh
   jq --arg a "<app>" '.apps[$a].caps.ai_usd_per_app_month = 45' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
   jq -e --arg a "<app>" '.apps[$a].caps | (.ai_usd_per_app_month <= 45 and .ai_usd_per_player_day <= 5)' "$cfg"   # prints true
   ```
3. Set **both** secrets with the same value (Dependabot's Plan fails without its copy):

   ```sh
   gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
   gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
   ```
4. Plan first: Actions, "Apply/Plan Changes", Run workflow on `main` with *apply* off. The plan must show exactly one change: `aws_ssm_parameter.apps_config` updated in place (its value is sensitive). Anything else: stop. Then run it again with *apply* on (the hourly scheduled apply would also pick it up).
5. Check, within a few minutes: a signed-in page's `GET /_platform/v1/ai/budget` for a fresh player answers `{images, texts}` that are larger than before (more room: the count ceilings, 20 images and 40 texts a day, still bind first for a player). The config is cached 60 seconds per warm Lambda.
6. Delete the temp file: `shred -u "$cfg"` (or `rm`).

**Undo:** set the number back (20), repeat steps 3 and 4. Spending already metered stays; a lowered cap only refuses new calls. The app's own `app.json` cap still applies (it may say less than the config; `lowest wins`).

## 2. Add Bluesky handles to an app's allowlist

`platform/scripts/allowlist.mjs` turns handles into DIDs and checks each **both ways** (handle to DID through the public AppView; then the DID document, from plc.directory or the did:web host, must list `at://<handle>`). It makes only public GETs; it never reads or writes `APPS_CONFIG`.

```sh
printf '%s\n' alice.example.com bob.example.com > handles.txt     # one per line, @ optional
node platform/scripts/allowlist.mjs --file handles.txt            # or: ... alice.example.com bob.example.com
```

Exit 0 and a table plus the fragment `"allowlist_dids": [ ... ]` when every handle passes. Exit 1 and **no fragment** if any fails (a mismatch, a handle that no longer resolves, a malformed handle), with the failing handle named; fix the list and run again. Exit 2 is a usage error. Then:

1. Merge the fragment into the app's `allowlist_dids` in the working copy of the config from section 1 (union with the DIDs already there; `jq -s` or by hand), re-run the `jq -e` check, and look at the handles once more with your own eyes: a DID is permanent, a handle is not.
2. Set both secrets, plan, apply, as in section 1 steps 3 and 4. The `apps_config` validation refuses a malformed DID.
3. Check with the player: they sign in and `/_platform/v1/me` answers 200. A DID that is not on the list is refused at login and a session whose DID was removed answers 401 on its next call (within 60 seconds).

**Undo:** remove the DID from the list and apply; the player's data stays until it expires or is erased (`DELETE /me`, `purge-app.mjs`).

## 3. Test each off switch

Each test is a pair: turn off, see the answer, turn on, see it work. Do them on a quiet moment and **one at a time**; turn each back on before the next. Use the app's own page for anything that needs a session. "Takes effect" is read from the code (`src/config.mjs`: the config is cached 60 seconds per warm Lambda; `src/openai.mjs`: the key is read on every AI run, no cache). The time to *apply* a config change is the Apply workflow's own run time, which nobody has measured yet: write it down.

| Switch | Turn off | Expected answer | Takes effect |
|---|---|---|---|
| One app | `"enabled": false` for the app in `APPS_CONFIG`, apply | every `/_platform` call for that app: `410 {"error":"closed"}`; the page shows "closed"; other apps answer as before | apply run, then at most 60 s |
| Whole platform | `"platform_enabled": false`, apply | every call for every app: `503 {"error":"closed"}` | apply run, then at most 60 s |
| AI key | delete `/apps/openai-api-key` or put the value `unset` (commands in README) | a **new** AI run: `503 {"error":"AI is off"}`, nothing reserved, no lock left; finished creatures and texts are still served; a free reuse of a finished result still answers 200 | the next AI run, seconds (no cache, no apply) |

Test each without a login for the first two (the platform checks the switch before the session):

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://<app>.build.bitterbridge.net/_platform/v1/me
```

Normal (on) is `401` (no session); app off is `410`; platform off is `503`. Check one other app the same way: with only one app off, it must still say `401`.

For the AI key, signed in on the app's page, open the browser console and start a recipe the player has **not** run before (a finished one is reused for free and says 200):

```js
fetch('/_platform/v1/ai/run', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({recipe:'<recipe name from app.json>', ref:'<a moot ref the page shows>', params:{}})}).then(r => r.status + ' ' + r.url)
```

Off: `503`. On: `202` (a job started) and the job finishes. Do not use `ref` or `params` outside the recipe's own choices (that is a 400, not the switch).

**Limits to know:** the switches stop new calls. A job already queued or running is not stopped by a kill of the app or platform (the worker checks the key, not the flags); it finishes, and its cost was already reserved. Nothing here deletes data: that is `purge-app.mjs` (README, after killing the app).

**Turn back on:** `"enabled": true` / `"platform_enabled": true` and apply; put the key back with `aws ssm put-parameter ... --overwrite --value "$OPENAI_API_KEY"` (README, "The OpenAI key"). Repeat the checks: `401` from curl, and a `202` AI run. If anything answers otherwise, the switch is not the cause: read the Lambda's log for the call's `outcome`.

## 4. When the money runs out (what a player sees)

The meter refuses before spending, and the refusals are clean (tested in `test/ai.test.mjs`): a player at their day cap, or an app at its month cap, gets `429 {"error":"over budget"}` (or `"daily limit"` at the 20 image / 40 text count), no lock is left, no job, no OpenAI call; `GET /ai/budget` answers `{images:0, texts:0}`; other players and other apps are unaffected. A tripped meter (an actual cost over its reserve) or an unreadable meter answers `503 {"error":"AI is off"}` until cleared by hand (README, "Clear a tripped meter"). The app's page must show these as "out of AI for today/this month", not as an error.
