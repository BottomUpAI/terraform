# An app's audience: who may play

Nathan, Dec 23: "In general, I would like anyone from the Simcluster on Bluesky to be able to play." An app's **audience** adds people to its allowlist from public Bluesky lists, starter packs and the mutuals of an account he names. It is set only by his config (`APPS_CONFIG`, `apps.<name>.audience`) and never by an app's manifest (`app.json` has no such field, and the builder refuses unknown keys). A new app still admits no one.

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
  "max_add":       25,
  "audience_files": ["audience/<name>.json"]
}
```

`audience_files` is optional and **off by default**: with none, nothing below changes and the Lambda makes no read of the apps bucket for audiences (see "The Simcluster's audience file").

At most 12 sources (lists, packs, mutuals and files together), 12 block lists, 50 `deny_dids`, `max_add` 0 to 500 (default 25). Every `block_lists` entry must be a list owned by `owner_did`, so a block list always comes from an account he controls. The same rules are checked by `apps_config`'s validation in `apps.tf` (so a typo fails the plan) and by `parseAudience` in `src/audience.mjs` (a config whose audience doesn't parse is refused whole, 503, so a mistyped block list is never read as "no block list"). The list URIs hold other people's DIDs, so the config stays in the Actions secret, never in the repo. The SSM parameter holding it is limited to 4 KB (`apps.tf` stops a plan over 4,000 bytes); the people are in the table, so only the few dozen bytes per source count.

## The Simcluster's audience file (`audience_files`, off by default)

The small-council Simcluster membership service writes one JSON file per app into the apps bucket, `audience/<name>.json` (the format is `infra/simcluster/FORMAT.md` in the small-council repo). `audience_files: ["audience/<name>.json"]` makes the hourly refresh read it as **one more source**, the same kind of list as a pack but read from the bucket, so a Bluesky outage or an AppView that hides accounts does not touch it. The list must be exactly one entry, `audience/<this app's name>.json` (the app's own name, so one file per app, in a list and not a map or a string); another app's file, a second entry, another prefix or a deeper path is refused. It counts toward the 12 sources. The Terraform validation and `parseAudience` agree on all of that. The file's own `app` must also equal the app being refreshed.

**Reading.** A plain GET once an hour (no conditional request: an unchanged file is read and found the same, which is not an error and changes nothing; the file is at most 2 MiB). The read has a byte limit (a `Content-Length` over 2 MiB is refused unread, and the stream is cut at the limit too) and a 20 s timeout. The file is parsed by `src/audience-file.mjs`, a port of the reference reader: UTF-8 with no BOM, strict JSON with no duplicate keys or NaN, integer `v` (1) and `count`, exact `YYYY-MM-DDTHH:MM:SSZ` timestamps, sorted unique DIDs (at most 50,000), `count` and `sha256` checked when present, valid `deny` entries, unknown fields ignored.

**What each failure does.** Every row is "a source that can't be read completely": status `failed`, reason `audience_failed`, the last good list stays untouched, the `apps-audience-failed` alarm counts it (after three in a row), and the status item's `file_outcomes` names the code, in the order of the keys.

| `file_outcomes` | What happened |
|---|---|
| `missing` | no such object, or the role may not read it (without `ListBucket` S3 answers 403 for a missing key; 403 and 404 are treated alike and say nothing more) |
| `read` | any other S3 error, a stream that broke, or no answer in 20 s |
| `too_big` | over 2 MiB, or a `deny` over 5,000 |
| `malformed` | anything the strict parse refuses (wrong `v`, wrong `app`, bad hash or count, unsorted, bad DID, not UTF-8, a `generated_at` more than an hour ahead...) |
| `stale` | past its `expires_at`, or `generated_at` more than 4 days ago (the writer is daily and expires at 7 days: two missed runs show here first) |
| `rollback` | `generated_at` older than the last file that was accepted (stored as `file_gen`): an older file put back never replaces a newer list |
| `ok` | read and valid |

A file that is valid but moved a lot gets the guards every source has, with the same status, alarm (`apps-audience-held`) and logging and the same attended `accept` with `expect_count`: a file that shrinks below 70% of its last count (or to nothing), or that adds more than `max_add` people, is **held**; the last good list stays and `accept` must carry the count shown. An empty file is held when there was a list. **What a hold removes at once and what waits.** A hold keeps the last good list, with one exception for people the Simcluster *dropped* (someone who opted out or blocks the owner is simply absent from `dids`, not in `deny`): a held refresh still **removes** a person who was named by the file at the last accepted refresh and is absent from the file now, unless a pack, list or mutuals read this hour still names them. It never adds anyone, and the person must have come from a file (people only a pack has never leave this way: a shrunken pack is the AppView leaving accounts out, which is exactly what the hold is for, as in the plan's rule that a shrunken refresh keeps the last good list). Counts show it as `removed_now`. **What waits for the accept:** everything else, and in particular any hold where the file looks like a writer fault: the file shrank below 70% of its last count (or to nothing), or more than 30% + 3 of it would go. Then the whole list stays, the dropped people too, until an attended accept. A file that can't be read (any failure in the table below) removes no one. The same removal also runs when the refresh *fails* on something else (a block list that can't be read), but only in a config whose sources are all files: with packs, lists or mutuals that may not have been read this hour there is no way to tell a dropped person from one a pack still names, so a failed refresh with other sources removes no one. A hold that a pack, list or mutuals tripped (it shrank, or added more than `max_add`) removes no one either, even if the file also dropped someone. The bound is **cumulative**: the baseline is the file set at the last accept, so however many hours or days a hold lasts, at most 30% + 3 of that set can leave before the accept. The write is conditional on the stored list not having changed since it was read: if an accept finished meanwhile the removal is skipped, silently. Adding or removing a file in the config is a change of sources, as for any source: additions are counted against the people already listed and the shrink check is skipped for that refresh.

**Deny.** A file's `deny` joins the denied people for the app, stored on its own (item `filedenied`), applied at sign-in beating `allowlist_dids` and the file's own `dids`, and, as for block lists, **it only grows by itself**: a person dropped from `deny` stays denied until a person runs the refresh with `accept_unblock` (the refresh is `held`, `audience_shrunk`, with `file_denied_would_free` as a count). So the Simcluster owner clearing an always-out person needs that attended step. A file that parsed but is `stale` or a `rollback` still adds its `deny` (more people denied is the safe side) and admits no one; a malformed file changes nothing. **Overlapping refreshes (every app, file or not).** The stored list and the denied sets carry a revision, and a refresh writes them only if the revision it read is still there. If a person's `accept` or `accept_unblock`, or a newer refresh, wrote meanwhile, the slower refresh stops, writes nothing more, leaves the winner's status alone and answers `superseded` (logged as `audience_superseded`; no alarm counts it and it is not a failed refresh). This is the one change for an app with no file, and it covers the stored list and the block lists' `denied` write (both now conditional): two overlapping refreshes used to both write, the later write winning; now the one that wrote second stops. Every item the refresh may write is read before it reads any source, so an accept that lands during the slow reads is never undone. A refresh that is about to report a failure or a hold looks at the list's revision once more and answers `superseded` if it moved, so it can't overwrite the status of an accept that finished meanwhile (a tiny window remains between that look and the status write). Two refreshes in a row that are superseded (nothing wrote a status in between) are a failure (`audience_failed`, `superseded_streak` in the status, counted in `fail_streak`), and a stored revision that is not a whole number (the list, the denied sets, the fileset or the status) is a failure with reason `bad_rev`: a person must look at the item. The status item is written conditionally too, and a streak is not turned into a failure if the list or the status moved in the moment before. A fileset that could not be written is a failed refresh (`store_failed`, `fileset_write_failed` in the status, counted in `fail_streak` and by the failed alarm after three), though the list itself was stored; the next accepted refresh heals it. Items written before this change have no revision and work as revision zero. A file's `deny` that grows by more than 25 people (or 10% of the base, whichever is larger) since the base is **held** (`audience_growth`, the usual alarm; the status carries `file_denied_would_add`, in a member hold or a failed refresh too). The base is 0 for a first write (so a first deny list is limited to 25 unattended), then the stored size at the last release or `accept_unblock`; it moves up on its own to the stored size a week after it was set, so an honest drip needs no person and a flood of 25 an hour does. **Unattended growth is therefore at most one room a week**, and a growth that stays held for over a week with nobody looking is counted from the new base and may be stored on its own (the stored part never exceeds one room; the alarm has been firing all week). The figure `accept_unblock` must carry is the same `file_denied_would_add`. A deny list over about 300 KB (5,000 entries or long `did:web` names) makes the file `too_big`, never a store failure, the new deny is not stored and the list stays. The same limit applies to a stale file's deny. **The accept must carry both numbers it saw**: `expect_count` (the `count`) and `expect_deny_add` (`file_denied_would_add`, a whole number from 0 to 5,000, within 25 of what the file adds now, as `expect_count` is within `max_add`; the handler drops anything else, so the accept is held). The deny is stored only after the accept passed its own checks: a refused accept (a wrong member count, an oversize list) stores nothing, and the held status still shows `file_denied_would_add`. A released growth *is* stored even if the refresh then fails only because a file is not ok (stale, rolled back) or a block list can't be read, since more people denied is the safe side (people the file dropped are still removed, under the same bounds); and a file never denies the `owner_did` of the config. Removing the file from the config stops its denying at once (the stored item is left). Unlike the block lists a file never shuts the audience: while no file has been read, the other sources' people are still let in.

Nothing in the status, the logs or `scripts/audience.mjs` carries a DID, a handle, a key or a bucket name: only counts and the codes above.

### Turning it on (attended, Nathan only; nothing here has been applied)

IAM: the Lambda role gets `s3:GetObject` on exactly the objects the configs name (`<apps bucket>/audience/<app>.json`, one per app that names its file; never `audience/*`) and nothing else (no `ListBucket`), only while some app's audience names `audience_files` (the `apps_audience_file_keys` local in `apps.tf`). With none the role is unchanged. The writer's own role (`s3:PutObject` on the exact keys, one per app) belongs to the Simcluster service, not here.

**A union, not a side by side.** One app cannot compare two audiences at once: the stored list is one union of all its sources. So the first step adds the file *alongside* the packs and mutuals. What the union does: the app admits everybody the old sources admit plus everybody in the file, minus the file's `deny`. What it does **not** guarantee: it does not show who the file would admit alone, and it does not drop anyone the packs still list (a person who opted out or blocks the owner, whom the file leaves out, stays in through the packs until the packs are removed; but a `deny` from the file removes them at once). It also counts every person the file adds as "added" when the sources change, so the first union may be held by `max_add`. Check the file by itself first (see 2).

1. **Merge and apply the Terraform change** (the validation accepts the key; the Lambda code has the source; nothing changes for any app until a config names a file). The first plan with no `audience_files` shows no IAM change.
2. **The check is the Lambda's own status (counts and codes only).** There is nothing to download: "Attended steps" 5 below reads the file through the platform and prints `file_outcomes` and counts, no DID. To make sure nothing is admitted before you have looked, set `"max_add": 0` in the same config edit for that first refresh (any person the file would add is then held, whatever the size), and put your normal `max_add` back after the accept. `scripts/audience.mjs --files-dir` also exists, but it needs a local copy of the file, which is a list of people on disk: use it only if you must, in a new directory made with `mkdir -m 0700`, with the one file copied in, and delete the directory (`rm -r`) right after the run. Prefer the status.
3. **Add the file next to the old sources** in the working copy of the config (`ATTENDED.md` section 1): `"audience_files": ["audience/<app>.json"]` inside the app's `audience`, leaving `lists`, `starter_packs`, `mutuals_of`, `block_lists`, `owner_did` and `deny_dids` as they are. Set the secret and apply as steps 2 and 4 above (the plan adds the `AudienceFiles` statement to the role policy and nothing else).
4. **Refresh by hand and look at the counts** ("Attended steps" 5 below, no `accept`). Expect `held` with `audience_growth` if the file adds more than `max_add` people: read `count`, `added`, `per_source` (the file is the first entry: keys sort before `list`) and `per_added`, and `file_outcomes` (`["ok"]`). `file_denied` is the number of people the file denies. If `file_outcomes` is anything but `ok`, nothing was stored: see the table.
5. **Accept** ("Attended steps" 6 below) with the `count` you saw as `expect_count`. The audience is now the union.
6. **Only later, remove the packs and mutuals** (and keep `block_lists`, `owner_did` and `deny_dids`: they are the owner's own lists and still win). That is a change of sources, and it needs no accept to take away: the shrink check is skipped for a changed set of sources, so at the **next hourly refresh, unattended**, the people only the packs and mutuals had leave the list (nobody tells you first; additions beyond `max_add` are still held as in step 4, the removals are not). Before you remove them, check with the status counts what the file alone would give (`count` of the file's own entry in `per_source`). Do it once the file's counts have matched what you expect for a few days and `file_outcomes` has stayed `ok`. To use *only* the file, the config's audience becomes `{ "audience_files": [...], "block_lists": ..., "owner_did": ..., "deny_dids": ... }`.
7. **Watch**: `file_outcomes` `ok` each hour, `fail_streak` 0. A stale or missing file never empties the audience: the last good list stays, the `apps-audience-failed` alarm fires after three hours, and the writer, not the platform, is what to fix.

**Undo.** Remove `audience_files` from the app's audience in the config and apply: the file is no longer read, its deny stops at once, the stored list stays until the next refresh replaces it (the sources changed, so additions are held, shrink is not; accept it or remove the whole `audience`). If a bad file was accepted, restore the old sources in the config and accept. The statement `AudienceFiles` leaves the role policy at the next apply once no app names a file. To delete what was stored: `filedenied` joins the items in the undo step 10(b) below.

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

Logs and the `status` item carry counts only (members, added, removed, per-source counts, and for audience files the outcome codes): no DID, no handle, no list address, no file name.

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
     --cli-read-timeout 300 --payload '{"audience_refresh":{"app":"<app>","accept":true,"expect_count":<the count it showed>,"expect_deny_add":<file_denied_would_add>}}' out.json && jq . out.json
   ```
   If the held status shows `file_denied_would_add`, add `"expect_deny_add":<that number>` inside `audience_refresh`; without one, leave the key out (the payload is JSON).

   The accept re-reads the lists: its `count` must be within `max_add` of the `expect_count` you gave, or it is held again (do not just run it again: look at the sources first). To free someone from the block list, add `"accept_unblock":true`. Expect `"outcome":"ok"`. A `"failed"` is a source that could not be read: nothing was stored; run it again, or read the Lambda log (`aws logs filter-log-events --region us-east-1 --log-group-name /aws/lambda/apps-platform --filter-pattern '"audience_failed"'`).

   **`"outcome":"superseded"`** means another write (a newer refresh, or your own accept racing the hourly one) got there first and this call changed nothing: read the status item, and run the accept again with the `count` it shows now. `scripts/audience.mjs` only previews and writes nothing, so it has no such outcome. **The alarms are account-wide:** `apps-audience-held`, `-failed` and `-stale` count log lines of every app together (the metric has no app dimension), so with several apps in the audience a quiet app can hide behind a busy one; the status item and the log line name the app.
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
   for sk in members denied filedenied fileset superseded status; do
     aws dynamodb delete-item --region us-east-1 --table-name apps-platform --key "{\"pk\":{\"S\":\"audience#<app>\"},\"sk\":{\"S\":\"$sk\"}}"
   done
   ```

   (c) Revert the pull request to remove the schedule and alarms (nothing else uses them). Players' own data stays until it expires or is erased (`DELETE /me`, `purge-app.mjs`).
