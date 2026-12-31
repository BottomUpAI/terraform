# An app's audience: who may play

Nathan, Dec 23: "In general, I would like anyone from the Simcluster on Bluesky to be able to play." An app's **audience** adds people to its allowlist from public Bluesky lists, starter packs and the mutuals of an account he names. It is set only by his config (`APPS_CONFIG`, `apps.<name>.audience`) and never by an app's manifest (`app.json` has no such field, and the builder refuses unknown keys). A new app takes the `default` entry (`ATTENDED.md`, "A new app").

Nothing here has been run against Bluesky or AWS by the council. The steps for a person at a terminal are at the end.

## Stored list, not a live check

A live check at login would page the whole list for every login and every session check (Bluesky has no public "is this DID in that list" call; mutuals are two full follow lists), and a Bluesky outage or rate limit would lock everyone out. The platform instead keeps the audience in its table (DynamoDB, no 4 KB limit; one item of at most 5,000 DIDs, about 180 KB, under DynamoDB's 400 KB) and an **hourly refresh** reads the lists. Every request reads the stored list once a minute per warm Lambda. The price is lag: someone who leaves a list stays for up to an hour (and a minute); someone on his **block list** is refused within a minute of a refresh storing it (an attended refresh, the block list step below, makes that the next minute).

| | Stored, hourly refresh (chosen) | Live at login |
|---|---|---|
| Login speed and cost | one cached table read | 2 to 30 AppView calls per login and per session check |
| Bluesky down or rate limited | everyone already listed still plays | nobody can sign in |
| Removal from a list | within the hour (the next refresh) | at once, but only at the next login |
| Someone else's list is hijacked | the guards below hold it; the last good list stays | every change is live at once |
| Fail-closed | yes: a table that can't be read is a 503 | yes, but a Bluesky blip is a lockout |

Mutuals are computed the same way (his follows that follow back), so they cost two full reads per refresh and nothing at login.

## The config (his secret, never the app's)

```json
"audience": {
  "lists":         ["at://<did>/app.bsky.graph.list/<rkey>"],
  "starter_packs": ["at://<did>/app.bsky.graph.starterpack/<rkey>"],
  "mutuals_of":    ["did:plc:..."],
  "block_lists":   ["at://<owner_did>/app.bsky.graph.list/<rkey>"],
  "owner_did":     "did:plc:...",
  "deny_dids":     [],
  "max_add":       25
}
```

At most 12 sources (lists, packs and mutuals together), 12 block lists, 50 `deny_dids`, `max_add` 0 to 500 (default 25). Every `block_lists` entry must be a list owned by `owner_did`, so a block list always comes from an account he controls. The same rules are checked by `apps_config`'s validation in `apps.tf` (so a typo fails the plan) and by `parseAudience` in `src/audience.mjs` (a config whose audience doesn't parse is refused whole, 503, so a mistyped block list is never read as "no block list"). The list URIs hold other people's DIDs, so the config stays in the Actions secret, never in the repo. The SSM parameter holding it is limited to 4 KB (`apps.tf` stops a plan over 4,000 bytes); the people are in the table, so only the few dozen bytes per source count.

## Who is let in

A DID may sign in, and keep a session, when it is in `allowlist_dids` **or** in the stored audience, **and** it is not in `deny_dids` or the stored block list. **The block list always wins**, over the audience and over `allowlist_dids`. With `block_lists` in the config and none ever read, the audience admits no one (`allowlist_dids` still do): a block list that was never read is not an empty one. If the table can't be read, the answer is 503 and no one is let in. The login checks, and the callback checks again for the DID that really signed in.

## What a refresh does, and what it refuses to do

Every hour, and when someone invokes it (below), for each app with an audience:

1. Reads the block lists and stores them on their own, whatever happens next. A block list that can't be read, is too big for a table item, **stops the refresh** (`failed`) and keeps the last stored denied set. A block list that reads **shorter** than before (the public AppView may leave out accounts that block each other, so a short read is suspect) never frees anyone by itself: the denied set only grows, new names are added at once, and the people who dropped out of the read stay denied until a person runs the refresh with `accept_unblock` (status `held`, `denied_would_free`). Only the block lists are stored; `deny_dids` come straight from the config. And until a denied set read from exactly the block lists in the config is stored, **the audience admits no one** (`allowlist_dids` still do).
2. Reads every source (retries twice, a 150 s limit for the whole refresh). **Any source that can't be read completely** (an error, a malformed answer, a list cut at 10,000 members, a deleted pack) leaves the last good list untouched. Status `failed`.
3. Compares with the last good list **while the sources in the config are unchanged**: a source that shrank below 70% of what it had (or to nothing), or a list that lost more than 30% plus 3 of its people, is **held**. A source that adds more than `max_add` people who were not in the list before is **held**, and so is a refresh that adds more than twice `max_add` in all: a pack someone else edits can't flood the audience. An audience over 5,000 is held.
4. With no list yet there is nothing to compare with: every member counts as "added", so a first refresh above `max_add` is held until a person **accepts** it. That is the attended seeding. After the sources change in the config, additions are counted against the people already listed and the shrink check is skipped (they are not the same sources).

A held refresh changes nothing but the status item, logs `audience_held` (the CloudWatch alarm `apps-audience-held` counts it), and the last good list stays in use. A person accepts it after looking at the sources: invoke with `accept` (the accept step below). `accept` must carry `expect_count`, the `count` the held status showed him: it re-reads the lists and lets a result through only if it is within `max_add` of that number (none, a stale number, or a list edited after he looked is held again, and a repeat of the same accept doesn't loosen it). It never frees a person from the block list (that is `accept_unblock`). It lets through a growth or shrink hold only, never a failed read or an audience over its size limit (5,000 people, and about 300 KB for the item). Three failed hours in a row raise `apps-audience-failed`, and `apps-audience-stale` rises when no refresh has succeeded for three hours, whatever the reason (a timeout and a missing schedule leave no line of their own; it is always in alarm while no app has an audience). **The alarms notify no one until `apps_alarm_topic_arn` names an SNS topic**; until then, `status` below is the place to look.

**Known limits, not fixed:** a pack someone else edits can still add up to `max_add` people an hour (twice that over all sources) without a hold, and can swap people in and out at that rate: the status item and the hourly counts are where that shows, and the block list is the fast lever. Adding just over the limit every hour keeps refreshes held, which freezes the list (removals don't apply) until a person accepts. And a `403` at sign-in tells anyone who can read a public pack that a member is on the block list or in `deny_dids`.

Logs and the `status` item carry counts only (members, added, removed, per-source counts): no DID, no handle, no list address.

## What a player who isn't on the list sees

A kind page (sign-in and its callback are page navigations, and CloudFront forwards no `Accept` header, so the page is the default and has no inline style, because the platform's CSP is `default-src 'none'`), (the code can answer the same words as JSON to a caller that sends `Accept: application/json`, but CloudFront forwards no `Accept`, so through the real site it is always the page): the game is shared with people in the Simcluster community and a few friends of its maker; their account isn't on the list yet; to play, ask whoever shared the link, or write to the maker on Bluesky and ask to be added. It names no one and contacts no one, nothing is stored, and it is the same for someone on the block list, so it says nothing about why.

## Off switches (all unchanged, and one more)

Every switch from `ATTENDED.md` still works: one app (`enabled: false`, 410), the whole platform (`platform_enabled: false`, 503), the AI key. The audience adds:

- **Stop reading Bluesky:** `aws events disable-rule --region us-east-1 --name apps-audience-refresh` (the list in the table keeps working; Terraform turns the rule back on at its next apply, so also remove the audience from the config if it should stay off).
- **Close the audience, keep the hand-made list:** remove `audience` from the app in the config and apply; only `allowlist_dids` count. The stored items are left; the undo step deletes them.

## Attended steps (a person at a terminal; apply nothing before 1 to 3 are merged)

Needs: AWS CLI rights to invoke `apps-platform` and read the `apps-platform` table, `gh` rights on the terraform repo's secrets, `jq`, Node 22.

**Order of merges.** The apps-caps change (app month ceiling $20 to $45) is already on `main` here. Merge this pull request, let its Apply run, then follow the steps below. The small-council apps-caps pull request (the builder accepts caps up to 45) still merges after the platform apply, as `ATTENDED.md` says; the small-council pull request for this feature (a plan and a report, no code) can merge any time.

1. **Preview, no AWS.** Make the working copy of the config (`ATTENDED.md` section 1, step 1) and add the app's `audience` block with the lists and packs from the plan's recommendation. Then:

   ```sh
   node platform/scripts/audience.mjs "$cfg" <app>
   ```

   It prints counts only: per source, the union, the block list, how many would be admitted. Exit 1 means a source could not be read or the audience is not valid. Check the numbers against the report (union of the packs and mutuals). Only public GETs are made.
2. **Check and set the secret** exactly as `ATTENDED.md` section 1, steps 2 and 3 (`jq -e` check, then both `gh secret set`). Keep the file under 3,800 bytes (`wc -c "$cfg"`): Terraform adds the ceilings, and the plan refuses a config over 4,000 bytes. **After any later edit of `block_lists`**, run the step 5 invoke once (without `accept`): until a denied set read from exactly those block lists is stored, the audience admits no one, for up to an hour.
3. **Check the account's Lambda concurrency before the apply.** This pull request reserves 25 concurrent executions for the platform (was 10; see "A burst of sign-ins" in the small-council plan): AWS refuses a reservation that leaves under 100 unreserved.

   ```sh
   aws lambda get-account-settings --region us-east-1 --query 'AccountLimit.[ConcurrentExecutions,UnreservedConcurrentExecutions]'
   ```

   Needs `UnreservedConcurrentExecutions` of at least 115 (the platform already reserves 10; `aws lambda get-function-concurrency --region us-east-1 --function-name apps-platform` shows it; the raise to 25 needs 15 more and AWS keeps 100 unreserved). A new account's default limit is 10 and then nothing could be reserved, so it is not that account; if the numbers are short, stop and ask for a quota raise, or set `reserved_concurrent_executions` back to 10 in `apps.tf` (the load test then shows a third of page requests throttled in a burst, and all 30 players still get in).
4. **Plan, then apply** ("Apply/Plan Changes" on `main`, apply off, read the plan). Expect: the Lambda code updated and its reserved concurrency 10 to 25, `aws_ssm_parameter.apps_config` updated in place, and new: `aws_cloudwatch_event_rule.apps_audience`, `_target`, `aws_lambda_permission.apps_audience_events`, three metric filters (held, failed, ok) and three alarms (held, failed, stale). Anything else: stop. Then apply.
5. **First refresh, by hand** (don't wait for the hour):

   ```sh
   aws lambda invoke --region us-east-1 --function-name apps-platform --cli-binary-format raw-in-base64-out \
     --cli-read-timeout 300 --payload '{"audience_refresh":{"app":"<app>"}}' out.json && jq . out.json
   ```

   The first refresh over `max_add` people answers `"outcome":"held","reason":"audience_growth"` with counts (`count`, `per_source`, `per_added`). That is expected. `count` is the whole audience stored, and the block list is applied at sign-in, so compare `count` with step 1's `union` (not "admitted"), and `denied` with the size of the block list on Bluesky itself: if it is much smaller, the public AppView is leaving accounts out and the refresh holds with `audience_shrunk`. An answer of `{}` means the app name is wrong or the app has no audience. Read the stored status as well (counts only):

   ```sh
   aws dynamodb get-item --region us-east-1 --table-name apps-platform \
     --key '{"pk":{"S":"audience#<app>"},"sk":{"S":"status"}}' --output json | jq '.Item | map_values(.S // .N // .BOOL // .L // .M)'
   ```
6. **Accept the seeding** once the numbers match what you expect (open the packs on Bluesky if in doubt):

   ```sh
   aws lambda invoke --region us-east-1 --function-name apps-platform --cli-binary-format raw-in-base64-out \
     --cli-read-timeout 300 --payload '{"audience_refresh":{"app":"<app>","accept":true,"expect_count":<the count it showed>}}' out.json && jq . out.json
   ```

   The accept re-reads the lists: its `count` must be within `max_add` of the `expect_count` you gave, or it is held again (do not just run it again: look at the sources first). To free someone from the block list, add `"accept_unblock":true`. Expect `"outcome":"ok"`. A `"failed"` is a source that could not be read: nothing was stored; run it again, or read the Lambda log (`aws logs filter-log-events --region us-east-1 --log-group-name /aws/lambda/apps-platform --filter-pattern '"audience_failed"'`).
7. **Check with one invited and one uninvited account.** Use an account that is on a list or a mutual (invited) and one that is on none (uninvited, a spare account). Neither is contacted by anyone. For each handle:

   ```sh
   # 302 to Bluesky's sign-in for an invited handle; 403 for an uninvited one.
   curl -s -o /dev/null -w '%{http_code}\n' "https://<app>.build.bitterbridge.net/_platform/v1/auth/login?handle=<handle>"
   # The uninvited one's page (what a browser gets: the kind words, no names).
   curl -s "https://<app>.build.bitterbridge.net/_platform/v1/auth/login?handle=<uninvited-handle>" | head -c 900
   ```

   Then sign in with the invited account in a browser on `https://<app>.build.bitterbridge.net`: the game opens and `/_platform/v1/me` answers 200. Sign in with the uninvited one: the kind page. Each login is limited to 10 a minute per IP.
8. **The block list.** Add the invited test account to the block list he owns (on Bluesky), run the step 5 invoke (no `accept`), wait 60 seconds: the invited account's next call answers 401 and a new login 403. Remove it from the list, invoke again, wait 60 seconds: it plays again. (A removal from the block list needs the second refresh too.)
9. **Watch the first day.** `status` stays `ok`, `fail_streak` 0; the Lambda log has `audience_ok` each hour and no `audience_held`. A held refresh means the last good list is in use, nothing is broken: look, then accept or fix the source.
10. **Undo.** (a) Remove `audience` from the app in the config; apply (steps 2 and 4). Only `allowlist_dids` count; sessions of people not on it end within 60 seconds. (b) Optional, delete what was stored:

   ```sh
   for sk in members denied status; do
     aws dynamodb delete-item --region us-east-1 --table-name apps-platform --key "{\"pk\":{\"S\":\"audience#<app>\"},\"sk\":{\"S\":\"$sk\"}}"
   done
   ```

   (c) Revert the pull request to remove the schedule and alarms (nothing else uses them). Players' own data stays until it expires or is erased (`DELETE /me`, `purge-app.mjs`).
