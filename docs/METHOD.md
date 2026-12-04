# The tracker's method, by version

The tracker (the daily `track` run and its `data` branch) turns what each MCP server sends into what the data says: what each tool is counted as doing, how a check's outcome is coded, and what counts as a change. Those rules are the method. Its version is `methodVersion` in [`src/method.ts`](../src/method.ts), and it is written into:

- every list file in `lists/` (`methodVersion`): the rules that gave each tool in it its kind;
- every change record in `endpoints.jsonl` and `feed.json` (`methodVersion`): the rules that recorded the change;
- every scan's `manifest.json` (`methodVersion`): the rules the scan ran with.

Files written before version 1.0.0 have no `methodVersion`. They were written by the rules in the scanner's history up to the commit that added this file.

A list file is rewritten only when the server's tools change, or when newer rules give one of them a different kind. A list file stamped with an older version therefore means the newer rules read that list the same way.

## Numbering

- **Major**: a field changes meaning or shape.
- **Minor**: a rule change that can move a tool to another kind, or change what is recorded as a change.
- **Patch**: a fix that changes no kind and no change record.

Every new version gets an entry below, in the same pull request that changes `methodVersion`.

## 1.2.0 (4 December 2026)

How tools are read changed, to cut false alarms on destructive, money and send. Tools can move to another kind, almost always down: from destructive, money or send to write or read. A list file is rewritten when one of its tools gets a different kind. What counts as a change, and how a check's outcome is reached, did not change.

- **A server's read-only mark against a name.** A name's acting word outweighs the mark only where it is the name's verb: first in the name (`delete_account`, `send_report`, `transfer_funds`), joined on with "and", "then" or "or" (`get_and_delete_file`), or after a word for a thing (`user_delete`). It does not where it is the thing read: after a word that reads (`email__get_send_stats`, `preview_clear_load_revenue`), before a word that ends the name and names something looked at, such as "status", "stats" or "history" (`publish_status`; but `delete_history` still destroys and `send_status_update` still sends), as a plural or an "-ing" form later in the name (`search_tweets`, `read_sending_status`), or as a word that is usually a thing before another verb (`style_purchase_buy_url`). A word that destroys always counts as the name's last word (`monitor_delete`, `lookup_table_delete`) and in its "-s" form (`user_deletes_account`), and elsewhere gives way only to a name that opens with get, list, fetch, read or preview. A word that sends or moves money does not give way to an opening word that reads (`get_send`, `query_withdraw`).
- **A server's read-only mark against a description.** A description outweighs the mark only where it says the tool itself acts. Added to what is set aside: an act after "will", "can" and the like whose subject is another party named with "the" or "a", from a closed list: the runtime, the user, the client, the caller, the provider, the host, the browser, the model, a human, the owner, the admin, the customer ("the runtime will silently drop"; "the tool", "it" and anything else, such as "the database will permanently delete", still count); an act that is only prepared ("Prepare removing one record"); and another tool's name in a chain of calls joined by arrows, or after "use", "call", "see" or "try" ("search_needs→get_need→send_message"). A tool's name elsewhere in a sentence still counts ("Invokes send_email", "Combines archive_thread and delete_thread").
- **Words used as things, anywhere.** An acting word in its bare form, not starting a clause and not said of anything, before a word for something looked at that ends the phrase, is a thing: "Aggregate send counts by status", "tweet queries" ("A tool that sends status updates" and "Slack helper: send status to the channel" still send). A dash between words, or an opening bracket, starts a clause, as a comma does. A web address is a name, not words ("for stake.link flows"). A heading before a colon is not the verb ("Purpose: Replace…"), though a word that destroys still counts anywhere after it. A money word that is usually a thing, before a word for something looked at that ends the name, names what is looked at (`purchase_status`, `trade_history`; `purchase_status_publish` still moves money). "Transfer" of something that is not money hands it over and is not money (`transfer_board`, `transfer_ownership`, `transfer_to_human`); `transfer_funds`, `transfer_token` and `transfer_domain` still move money.
- **`destructiveHint: true` where nothing else speaks.** A missing `destructiveHint` has not been counted since 1.0.0; only an explicit `true` is, and it is weak evidence because the MCP spec makes it the default. Where nothing else said what the tool does, it still made the tool destructive. Now a verb for making or ending something that the word lists leave out ("generate", "make", "render", "convert", "compose", "draw", "hang"), as the name's first word or the description's opening verb, says otherwise, and the tool is write (`hang_up`, "Make an AI video"). Not beside a money word or a plan, for a key, code, certificate or other secret, in "make sure", `make_clean`, `compose_down` or `compose_rm`, nor where the description has a word that destroys or says something is lost, replaced, discarded or changed in place. Where the hint alone still decides, the label's basis and the report say it rests on the spec's default.

Measured on the two labelled sets of November 2026 and on a fresh set drawn after these rules were fixed ([eval/](../eval/README.md)). A review after that draw narrowed four of the rules above back towards 1.1.0 where they let acting tools through (the closed list of other parties, money and send words in names, the "-s" form of a word that destroys, and a money word before a word looked at only where that ends the name), and an adverb before a bare acting word no longer makes it a thing looked at. Those fixes move no tool in any of the three labelled sets.

## 1.1.0 (26 November 2026)

What counts as a change, and how a check's outcome is reached, changed. How tools are read did not: no tool moves to another kind.

- **Why a check ended as it did.** Each check now records an error class: `ok`, `timeout`, `dns`, `tls`, `connect`, `http_4xx_auth` (a 401 or 403 with a `WWW-Authenticate` header), `http_4xx_other` (any other 4xx, including a 401 or 403 without that header), `http_5xx`, `protocol_error` or `invalid_json`. It also records the last HTTP status, the protocol version the server agreed to, and the retries made. These go in `lastCheck` and in `checkDetails` lines (`endpoints.jsonl`). The outcome letters keep their meaning, with one exception: a redirect, which this client never follows, is now not usable (`N`) where it was unreachable (`U`).
- **Retries and time limits.** Each request has 15 seconds, and each attempt 45 seconds in all. A check that times out, cannot connect, gets a 5xx or meets a name server not ready yet (`EAI_AGAIN`) is tried once more after the host's gap, unless that host has already timed out in the run. So some checks recorded `U` or `N` under 1.0.0 would now be `L`.
- **Flapping.** A list that differs from the saved one is read again. If the second read gives the same new list, the change is recorded. If it gives the saved list back or yet another list, the server is flapping. Its change is held back for that run, at most once in 7 days: a server that flaps again within 7 days of its last flap has the first read's list recorded as a change marked `unstable: true`. A held-back run does not count as confirming the saved list, so a later change's `since` covers the whole time it may have happened in. A second read that lists nothing proves nothing, so the change stands.
- **Host time.** Each host gets 10 minutes of the crawl per run. An endpoint left over is recorded as `host_budget_exceeded` in `checkDetails` and `lastSkipped`, not as a check: its outcome, its last check and its rest are unchanged. `hosts.json` counts how many runs in a row each host went over. It is written by the scan, so it is in the manifest.

## 1.0.0 (26 November 2026)

The first numbered version. It is the method as it stood when numbering began. Nothing about how tools are read changed with it.

- **Kinds.** Each tool is counted under the most serious thing its name, its own annotations or its description suggest it can do (`src/risk.ts`, `src/authority.ts`). That includes the label rules up to and including the false-alarm fixes of 2 November 2026.
- **Outcomes.** Each check is recorded as listed (`L`), sign-in required (`S`), not usable (`N`), unreachable (`U`) or no token (`T`).
- **Changes.** A change is a change in what the server sent: tool names, and a hash of each field (title, description, input schema, output schema, annotations). A change in the scanner's own reading of an unchanged list is not recorded as a change.
- **Manifests.** Each scan checks the folder it starts from against the previous signed manifest. It then writes `manifest.json` with a digest of the whole folder, the full sha256 of each file it wrote, and the result of that check, and the workflow signs it. See [verify-a-scan.md](verify-a-scan.md).
