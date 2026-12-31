# Attended steps: raise the cap, add players, test the switches

Nothing here has been run. Each step is for a person at a terminal with the rights it names. `<app>` is the app's name: its subdomain, `<app>.build.bitterbridge.net`, which is also the key in `APPS_CONFIG` `apps` and the file `registry/<app>.json` (`app.json` has no name field). Booth Six's is the one its builds folder carries. `APPS_CONFIG` holds no secret of the OpenAI kind, but it lists who may play, so never paste it into a chat, issue or log.

## What changed first (the pull request)

**Dec 23, evening: Nathan raised the limits ("$5/player and $100/month"): the ceilings are now $100 a month (one app and all apps together), $5 a player a day, 100 images and 200 texts a player a day. The numbers below are from the earlier raise; the steps are the same with 100 for 45. OpenAI's own project limit ($50) is separate and only he can raise it.**

The ceiling for `caps.ai_usd_per_app_month` is 45 (was 20) in `apps.tf` (the ceilings and the `apps_config` validation), in `src/config.mjs`, `src/manifest.mjs` and the built `dist/handler.mjs`. The platform month ($50, the same figure as OpenAI's own project limit, which Nathan set) and the $5 player day are unchanged. A ceiling is only a ceiling: each app's real limit is the lowest of the ceiling, its `APPS_CONFIG` cap and its manifest (`app.json`) cap, so nothing spends more until the config says so.

**Order, between the two pull requests.** Merge and apply this one (terraform) **first**; merge the small-council one (builder accepts caps up to 45) only after. If a builder-made `app.json` with a month cap between 20 and 45 reached the registry before this apply, the old Lambda would reject the manifest and every call for that app would answer 404. The same holds for a rollback of this change: first make every `app.json` and config cap 20 or less.

## 1. Raise the app's month cap in the `APPS_CONFIG` secret

Do this **after** the pull request is merged and its apply has finished (the Apply run on `main` is green). Before that the validation still refuses 45 and the deployed Lambda still clamps to 20.

1. Get the current value. GitHub never shows a secret again, so start from the copy you keep. If there is none, rebuild it from what is live (needs AWS read on `/apps/*`):

   ```sh
   umask 077; cfg="$(mktemp)"
   aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
     --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"
   ```

   (`ceilings` is added by Terraform and must not be in the secret.)
2. Edit the one number, but only for an app that is already there (a wrong name must not create a new entry), and check every app fits the ceilings (this prints no player data; it is the same rules as `apps.tf`, but `terraform plan` in step 4 is the real check, and the app-name rule here is only approximate). **A bad secret breaks Plan for all of Terraform, the hourly apply included, until it is fixed**, so check before step 3:

   ```sh
   jq -e --arg a "<app>" '.apps | has($a)' "$cfg"                    # must print true
   jq --arg a "<app>" '.apps[$a].caps.ai_usd_per_app_month = 45' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
   jq -e '(.platform_enabled|type=="boolean") and ([.apps|to_entries[] | (.key|test("^[a-z0-9][a-z0-9-]*$")) and (.value.enabled|type=="boolean") and ((.value.allowlist_dids // null)|type=="array" and all(.[]; type=="string" and test("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$"))) and (((.value.caps.ai_usd_per_app_month // 0)|type=="number" and .>=0 and .<=100)) and (((.value.caps.ai_usd_per_player_day // 0)|type=="number" and .>=0 and .<=5))] | all)' "$cfg"   # must print true
   ```
3. Set **both** secrets with the same value (Dependabot's Plan fails without its copy):

   ```sh
   gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
   gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
   ```
4. Once the secret is set, **the next push to `main` or the hourly scheduled apply applies it on its own** with no human plan step. So set it just after an hourly run (the cron is `0 * * * *`), or accept that the plan below is a look at what will happen anyway. Run Actions, "Apply/Plan Changes" on `main` with *apply* off and read the plan: exactly one change, `aws_ssm_parameter.apps_config` updated in place (its value is sensitive). Anything else: stop and set the secret back. Then run it with *apply* on (or wait for the hour).
5. Check. A fresh player's `GET /_platform/v1/ai/budget` will **not** show the raise: for a fresh player the day's counts (20 images, 40 texts) and the $5 day bind first, before and after. The raise shows only as room when the app's month is nearly spent. So check the config instead: the plan in step 4 showed the one change, the apply is green, and the Lambda's log for the app's next AI run shows no refusal for the month. Writing down the apply's run time here is part of the test.
6. Delete the temp file: `shred -u "$cfg"` (or `rm`).

**Undo:** set the number back (20), repeat steps 3 and 4. Spending already metered stays; a lowered cap only refuses new calls. The app's own `app.json` cap still applies (it may say less than the config; `lowest wins`).

### A new app

**Nothing to do.** An app the config doesn't name uses the entry called `default`: the guests every build starts with (the Simcluster lists and Nathan's mutuals; his word, Dec 31, 2026) and the household budget. Its list is stored once, for all of them, and refreshed hourly. `interview` never takes the default. Give an app an entry of its own only to make it differ: that entry is then the whole answer, and nothing is added from `default`. (Once, when `default` is first added or its sources change: its first refresh is held for a person; accept it with `"app":"default"` as in `AUDIENCE.md`. Until then only its `allowlist_dids` get in.) To close one app, give it `{"enabled": false, "allowlist_dids": []}`.

For an app that must differ, the same steps with a different edit: `.apps["<app>"] = {enabled: true, allowlist_dids: [...]}` in the working copy instead of step 2's one number (leave caps out: one household budget, $100 a month for all apps together, holds for every app; a cap is only for lowering one app on purpose). Check that nothing else moved, `diff <(jq -S . "$cfg.before") <(jq -S 'del(.apps["<app>"])' "$cfg")` prints nothing, then the `jq -e` check, then both secrets. The numbers in that check must follow `apps.tf` (`apps_ceilings` and the `apps_config` validation): it said 45 for a week after the ceiling became 100, and so refused a good config (Dec 30, 2026).

## 2. Add Bluesky handles to an app's allowlist

`platform/scripts/allowlist.mjs` turns handles into DIDs and checks each **both ways** (handle to DID through the public AppView; then the DID document, from plc.directory or the did:web host, must list `at://<handle>`). It makes only public GETs (an 8 s timeout, 256 KiB answers, no redirects; reserved TLDs and non-public `did:web` hosts are refused before any request); it never reads or writes `APPS_CONFIG`. Limits: the handle-to-DID step asks Bluesky's public AppView, not the handle's own DNS `_atproto` record or well-known file, so a stale or wrong AppView answer is only caught by the second step; and only the **first** `at://` entry of the DID document counts, as in the spec, so an account whose first entry is another handle fails (that is correct: the handle is not its handle).

```sh
printf '%s\n' alice.example.com bob.example.com > handles.txt     # one per line, @ optional
node platform/scripts/allowlist.mjs --file handles.txt            # or: ... alice.example.com bob.example.com
```

Exit 0 and a table plus the fragment `"allowlist_dids": [ ... ]` when every handle passes. Exit 1 and **no fragment** if any fails (a mismatch, a handle that no longer resolves, a malformed handle), with the failing handle named; fix the list and run again. Exit 2 is a usage error. Then:

1. Merge the fragment into the app's `allowlist_dids` in the working copy of the config from section 1 (union with the DIDs already there; the script's fragment is the body of a JSON object, so wrap it, `{ <fragment> }`, to feed it to `jq`, or merge by hand), re-run the `jq -e` check, and look at the handles once more with your own eyes: a DID is permanent, a handle is not.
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

Normal (on) is `401` (no session); app off is `410`; platform off is `503`. Check one other app that has a registry entry the same way: with only one app off, it must still say `401` (an app with no registry entry answers 404). Print the body too (`curl -s -w '\n%{http_code}\n' ...`): `closed` means the switch, `platform unavailable` means the config could not be read, which is not the switch.

For the AI key, signed in on the app's page, open the browser console and start a recipe the player has **not** run before and that is **not** `shared` (a finished one is reused for free and says 200; a shared recipe answers 200 for a finished creature and 202 for one being made, **before** the key is checked, so it cannot show the switch). Use a text recipe or a non-shared image recipe:

```js
fetch('/_platform/v1/ai/run', {method:'POST', headers:{'content-type':'application/json','x-platform':'1'}, body: JSON.stringify({recipe:'<recipe>' /* , ref:'<moot ref>' only for a recipe whose input is "moot"; params only if it has choices, each one of them */})}).then(async r => r.status + ' ' + await r.text())
```

Off: `503 {"error":"AI is off"}`. On: `202` (a job started) and the job finishes. Without the `x-platform: 1` header a state-changing call is a 403 whatever the switch says. Do not use `ref` or `params` outside the recipe's own choices (that is a 400, not the switch).

**Limits to know:** the switches stop new calls. A job already queued or running is not stopped by a kill of the app or platform (the worker checks the key, not the flags); it finishes, and its cost was already reserved. Nothing here deletes data: that is `purge-app.mjs` (README, after killing the app).

**Turn back on:** `"enabled": true` / `"platform_enabled": true` and apply; put the key back with the `put-parameter` command in the README's "The OpenAI key" (keep `--type SecureString`, or a deleted parameter comes back as plain text; the README's command puts the key on the command line, so do it on a machine nobody else uses). Repeat the checks: `401` from curl, and a `202` AI run. If anything answers otherwise, the switch is not the cause: read the Lambda's log for the call's `outcome`.

## 4. When the money runs out (what a player sees)

The meter refuses before spending, and the refusals are clean (tested in `test/ai.test.mjs`): a player at their day cap, or an app at its month cap, gets `429 {"error":"over budget"}` (or `"daily limit"` at the 20 image / 40 text count), no lock is left, no job, no OpenAI call; `GET /ai/budget` answers `{images:0, texts:0}`; other players and other apps are unaffected. A tripped meter (an actual cost over its reserve) or a meter that can't be read answers `503 {"error":"AI is off"}` until cleared by hand (a tripped one only; a meter whose table was busy, a transaction conflict, answers `503 {"error":"busy"}` and works on the next try) (README, "Clear a tripped meter"). The app's page must show these as "out of AI for today/this month", not as an error.


## AI jobs at once (parallel slots)

- Per player: `ai_slots` in the app's entry of `APPS_CONFIG` (1 to 4; absent is 3; anything else is 1, the old one-at-a-time). Lowering it to 1 turns parallel jobs off for that app at the next config read (60 s) with no deploy.
- Across the platform: `CEILINGS.ai_jobs_at_once` (16) in `src/config.mjs`. It must stay at least 9 under `reserved_concurrent_executions` in `apps.tf` (25): every running job is a worker holding one, and page requests need the rest. `test/load.test.mjs` checks this against apps.tf.
- Check on the table: `ai#global` holds at most 16 items (`slot#0` to `slot#15`: job id, app, expiry; no player), a player's partition at most four `lock#ai*` items and one `inflight#*` per running job. A slot nobody freed (a killed worker) goes by itself at its `expires_at`, 10 minutes after the run.
- Busy answers are not errors: `429 {"error":"busy"}` (the platform's 16 are taken) and `503 {"error":"busy"}` (the table was busy) both mean "ask again in a few seconds"; neither is "AI is off".
