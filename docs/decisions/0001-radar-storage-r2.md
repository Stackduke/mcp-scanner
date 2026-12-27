# 0001: Radar's history and evidence move from git to Cloudflare R2

- Status: accepted and applied. Phase 1 (the layout, the uploader, the backfill) and phase 2A (dual-write) ran from 27 November 2026. Phase 2B (the switch) is the change that carries this line: once it is on `main`, the scanner starts from the bucket, publishes there, and commits nothing to the `data` branch.
- Date: 26 November 2026
- Deadline: phase 2 live by about 5 December 2026. Missed: the last scan that fitted on the `data` branch is that of 18 December (`endpoints.jsonl` at 104,678,525 bytes, against a limit of 104,857,600). The runs of 24, 25 and 26 December scanned, then failed at the push ("this exceeds GitHub's file size limit of 100.00 MB"), so those scans were lost. The bucket holds every scan up to 18 December.
- 19 to 23 December: no scan of those days is in the bucket or on the branch, and why is not known for certain. Track's run numbers go from 72 (11 December) to 85 (24 December), so 12 runs were started in between. GitHub no longer lists any of them, nor answers for the one it can be asked about (the run of 18 December, whose id is in its manifest). Seven of them left the scans of 12 to 18 December. The other five fit one run a day from 19 to 23 December, failing at the same push, but their logs are gone.

## The problem

The Track workflow commits each day's scan to this repository's `data` branch, and the site and anyone else read it from there. The branch's main file is `endpoints.jsonl`: every endpoint from the MCP registry, with its recent checks and changes, rewritten whole each day.

| Date | `endpoints.jsonl` | Endpoints |
| --- | --- | --- |
| 20 Oct 2026 | 15.6 MB | 29,876 |
| 30 Oct 2026 | 27.7 MB | 34,739 |
| 12 Nov 2026 | 44.7 MB | 42,344 |
| 19 Nov 2026 | 55.3 MB | 46,216 |
| 25 Nov 2026 | 64.2 MB | 50,179 |

It grows by about 1.3 to 1.5 MB a day. GitHub refuses a push with a file over 100 MB. At that rate alone the daily push would fail around 19 or 20 December; with the per-check facts the check-outcomes change adds to each record, it fails around **15 or 16 December 2026**, and the tracker stops recording. The rest of the branch is no small matter either:

- `lists/` holds 24,165 files (64.4 MB), each endpoint's latest tool list. About 1,100 to 1,600 of them change each day.
- After 55 commits in six weeks, the branch's history holds 2.57 GB of file versions (205 MB packed). Every daily version of the 64 MB file is kept forever.
- The site's build downloads the whole branch as one archive (about 19 MB compressed) to read three kinds of file.
- The next step adds evidence: the raw response behind each check, as downloadable JSON. That is far more data than the lists, and git is the wrong place for it.

## Options considered

**Split the files in git** (for example, `endpoints.jsonl` in 16 shards by id). Each file stays under 100 MB for a while, but the history keeps every daily copy of every shard, so the branch grows by roughly the same amount each day. Clones and the site's archive download keep growing, and evidence still has nowhere to go. Good as a stopgap (see the fallback), not as the answer.

**Git LFS.** It moves large files out of the packed history, but every daily version is still stored, storage and bandwidth beyond a small allowance are billed by GitHub, every public download counts against that bandwidth, and readers need LFS-aware tools or GitHub's media URLs. The files get no cache headers we control and no stable per-file URL that a browser can read across origins.

**GitHub Releases** (a daily release with the files attached). Downloads are free and public, but any maintainer can replace or delete an asset, asset downloads do not answer browsers' cross-origin requests, and it misuses releases for data.

**Amazon S3 or Google Cloud Storage.** Both work, but public downloads are billed as egress (around $0.09/GB), which makes an open dataset cost more the more it is used.

**Cloudflare R2 (chosen).** Downloads are free (no egress charge), the S3 API means any S3 tool can read or copy everything out, create-only writes (`If-None-Match: *`, evaluated atomically by R2) and a bucket lock keep history from being overwritten, and a custom domain gives Cloudflare's cache, our own cache headers and CORS. Stackduke's domain and site are already on Cloudflare. The free tier covers today's use, and the cost at ten times today's size is a few dollars a month (below).

## The decision

History and evidence move to the R2 bucket `radar` (Stackduke's Cloudflare account, location ENAM, Standard storage), served publicly and read-only at `https://data.stackduke.com`. The layout is in [../data-layout.md](../data-layout.md). In short:

- `scans/<scan-id>/`: each scan's small records: `scan.json` (the sha256 of each of the scan's files), and the scan's `manifest.json` and signature when it has them.
- `snapshots/<scan-id>/`: each scan's copy of the data folder: the endpoints, every current tool list in one file, the feed, the servers table, the lookup, the registry state and the host counters (`hosts.json`).
- `lists/<endpoint-id>/<sha256>.json` and `evidence/<endpoint-id>/<sha256>.json`: one object per version, named by the hash of its content.
- `latest.json`: the one object that changes, written after everything else, naming the newest scan and listing every scan.

Every object but `latest.json` is written once and never changed or deleted.

Changes from the first proposal, and why:

- **One folder per scan, named by the scan's start time** (`2026-11-25T142908Z`), not one `checks/YYYY-MM-DD.jsonl.gz` per day. A second run on the same day (a manual re-run) would otherwise need to overwrite an immutable file. A run id was also considered, but scans taken from the data branch's history have none.
- **The manifest goes with the scan's record** (`scans/<id>/manifest.json`) instead of `manifests/<run-id>.json`, so one id finds everything about a scan.
- **Each scan stores the full endpoint file and a bundle of every current list.** A reader (the site's build, or a researcher) gets the whole picture of any day in two downloads, with no replay of earlier days. The content-addressed `lists/` objects keep each version on its own, so one endpoint's history can be read without the bundles.
- **The bulk has its own prefix, `snapshots/`, apart from the records under `scans/`.** R2's bucket rules (locks, lifecycle rules) match by key prefix only, and keys cannot change once readers use them. With the split, a future rule can treat the bulk and the records differently without moving anything.

**Decisions taken on 26 November 2026:**

1. **CORS allows any origin** (`*`) for `GET` and `HEAD`, without credentials: the data is public and anyone may build on it.
2. **Retention: never delete.** There is no lifecycle rule, and every object stays in Standard storage for good. Infrequent Access was considered and rejected at this scale. It saves only $0.005 per GB-month ($0.015 against $0.01). It has no free tier, so the 10 GB-month that Standard gives free would be lost, and it adds a 30-day minimum, a $0.01/GB retrieval fee, and a Class A operation ($9 per million) for each transition. At about 20 GB after a year, that would save cents a month at best, and every read of an old scan would cost money. Revisit if the bucket passes about 100 GB.
3. **The backfill strips servers tracked privately** (below), rather than leaving out whole scans.
4. **The backfill runs once, from GitHub,** as a one-off `workflow_dispatch` job in the `r2-upload` environment, so the key never leaves GitHub.
5. **The shard stopgap stays the documented fallback** (below), in case phase 2 slips.
6. **The `data` branch is frozen at the switch,** with a README pointing to `data.stackduke.com`. Its history stays readable, and it is never rewritten or deleted.

**What stays in git:** the scanner's code, the catalog, and the documentation. Nothing from a scan after the switch. The private data of servers tracked privately stays where it is, in the private repository; none of it goes to the bucket.

**What is public:** everything in the bucket, which is everything already public on the `data` branch today, except the records of servers now tracked privately (below). The bucket's S3 API is not public: only the upload job's key can write, and nobody needs a key to read.

**No new dependency.** The uploader uses Node's `fetch` and its own AWS Signature Version 4 signing, about 25 lines. AWS's two published S3 signing examples are the real test of the signing, and both pass. The tests also run the uploader against a local stand-in for the S3 API. That stand-in checks each request's signature with the same code that made it, so it shows the requests are wired up, not that the signing is right. The AWS CLI was considered: it cannot express "write only if absent, and otherwise compare hashes" without wrapping it in a script, which would be harder to test than the Node code.

## Privacy

The bucket is public, so nothing about a server tracked privately, or on the site of a vendor whose terms forbid publishing about it, may reach it. This is enforced in code, not only here:

- Planning a scan refuses the whole scan if any endpoint record, feed entry, `servers.json` row, tool list or `watched/` file belongs to a server watched with a sign-in. It reads only fields the scanner writes itself (`signedIn`, and ids of the form `signed-in-<vendor>`), so no server can block uploads by giving a tool a vendor's name. The refusal names no server, because workflow logs are public.
- Layout 1 has no place for any server watched with a sign-in, so all of them are refused, even a vendor the catalog marks `publish: true` (none is today). Publishing one would first need a key for its `watched/` file and for its list, whose id is not 12 hex characters.
- **Kept-off sites.** The catalog marks some vendors `forbidden`: their terms forbid publishing about their service (Sentry, Intercom and Airtable today).
  - **Which sites.** A vendor's sites are those of its server's address and its website, plus any other domain the catalog lists as the vendor's own (`sites`, such as `intercom.io` and `getsentry.com`). A host name ending in a dot (`mcp.sentry.dev.`) is the same host to DNS, so it counts as the same site, and the registry reader drops such addresses outright.
  - **The tracker** never checks an address on those sites. When a site becomes kept off, it deletes the endpoint's saved list and the site's `hosts.json` entries. Each run it also removes any other saved list about a kept-off site, using the same test as the uploader.
  - **The uploader** does not rely on the tracker. It refuses a whole scan with any endpoint record, feed entry, `hosts.json` host or tool list on such a site. A tool list is judged both by the host in its file name and by the address it was read from (`source`).
  - **It fails closed.** An address the uploader cannot read (missing, not a URL, or with no host, or a `hosts.json` key that is not a host name) cannot be shown to be off those sites, so the scan is refused too. A published list must have a readable `source`. The host in its file name is checked when it can be read; the tracker cuts long hosts short ("…") in file names, so the name alone is not an address. The tracker's own test (`onSites`) is unchanged. On the data branch's history this refuses nothing: the backfill's dry run plans the same 53 scans, byte for byte, as before.
  - **Third-party servers** for those vendors (another company's gateway on its own domain) are not the vendor's site, and stay published (decision of 26 November 2026).
- Beyond those fields, each file may hold only what the layout knows:
  - `feed.json`, `registry.json`, `lookup.json` and `hosts.json` may have only the top-level fields of the tracker's own types;
  - every `servers.json` row must be an endpoint of the same scan;
  - `lookup.json` must be exactly the lookup the tracker makes from that `servers.json`;
  - a `hosts.json` entry may hold only its two counters.

  A field added to the tracker later stops the upload until the layout is told it holds only public data.
- Before 24 October 2026 the `data` branch also held servers now tracked privately (12 commits, from 18 to 23 October), and from 16 to 23 October public endpoint records for Airtable and Sentry addresses. The backfill removes both, with their lists, feed entries and servers rows, rebuilds the lookup from the rows it keeps, and planning checks again. It never reads `watched/`. The totals in those days' `feed.json` never counted the servers tracked privately: the tracker added up public endpoints only.
- Tests cover each case.

## Security of the upload

The R2 key is a credential that can write to a public bucket, so only one small job ever holds it.

- **Separate jobs.** The `track` job reads what third-party servers send. It gets no R2 key and no OIDC token, and hands its output on as a workflow artifact. The `sign` job signs the manifest with Sigstore keyless signing. The `upload` job holds the R2 key and nothing else of value.
- **The upload job checks before it uploads.** It runs the scanner's code checked out from the workflow's own commit, never code from the artifact. `publish --require-signature` checks the folder with the scanner's own manifest check (`verify-manifest`):
  - the cosign signature, made by this repository's Track workflow;
  - the whole folder's digest (`tree`), which covers the lists the scan did not rewrite;
  - every file the manifest lists, against its sha256.

  It then refuses any file the layout has no place for. Each file is checked against the manifest again as it is read for upload, so a write to the folder after the check is caught. It also refuses a scan whose start time is in the future or more than 8 days ago, since the pointer never moves back and a scan dated ahead would hold it. `publish` to a bucket refuses to run without `--require-signature`; only `--unsigned`, given on purpose, skips it, and that is for the scratch-bucket check alone: `publish --unsigned --bucket=radar` is refused.
- **History cannot be overwritten, at two layers.** The uploader writes every key create-only and compares hashes when a key is already there. That protects against mistakes, not against a leaked key: an R2 token with Object Read & Write can also overwrite and delete. The bucket lock (setup step 7) closes that gap. Under it, no key under `scans/`, `snapshots/`, `lists/` or `evidence/` can be overwritten or deleted by anyone, an account admin included, until the lock rule itself is removed. A compromised `upload` job or a leaked key could then add a wrong new scan under new keys, or point `latest.json` at a wrong scan, and a reader who does not check signatures would take it. Since the switch the tracker itself starts from the bucket, so that alone is not the worst case: what it starts from decides which files it reads, rewrites and signs. So the next scan starts only from a scan signed by the Track workflow on `main` ([Restoring the data folder](#restoring-the-data-folder)). A wrong scan then stops the tracker until `latest.json` is put right. What is left is an older signed scan: pointed at one, the tracker would start from it, and its new scan would lack what the scans in between recorded. They stay in the bucket, and the run's log names the scan it restored.
- **Overlapping runs cannot move the pointer back.** `latest.json` is read again just before it is written, and written only if it is still the version just read (`If-Match` with its ETag, or `If-None-Match: *` when there is none). The run that loses a race reads it again and retries, so neither scan is dropped. So a backfill that runs alongside a scan is safe too. It has its own concurrency group rather than Track's: GitHub keeps one pending run per group and cancels the one already pending, so a second dispatch of a shared group could cancel a pending daily scan.
- **A busy store is asked again, not given up on.** A request answered 429, 500, 502, 503 or 504, or whose connection fails or times out, is sent again, up to 8 attempts in all, after a random wait of up to 1 s, 2 s, 4 s and so on (never over 60 s). A `Retry-After` header (seconds, or an HTTP date) can make a wait longer, never shorter, and is capped at 60 s too. Each request is safe to repeat: a create-only or conditional `PUT` that had in fact landed answers 412 (409 under the lock) on the retry, and the hash comparison and the pointer re-read above then apply. Any other 4xx answer is final.
- **A GitHub Environment holds the key.** Environment `r2-upload`, with deployment branches limited to `main`: only a job that names the environment and runs from `main` gets the secrets, so a workflow dispatched from another branch cannot use them. Repository-level secrets would reach every job.
- **The token can do one thing.** An R2 API token with Object Read & Write on the bucket `radar` only. It cannot list or create buckets, change settings (the lock included), or touch anything else in the account.

## Cost

R2 charges $0.015 per GB-month of storage above 10 GB-month, $4.50 per million Class A operations (writes) above 1 million a month, and $0.36 per million Class B operations (reads, HEAD) above 10 million a month. Downloads (egress) are free. Measured from the real data with the backfill's dry run:

| | Today | 10 times today |
| --- | --- | --- |
| One scan, stored | 50.8 MB (endpoints 12.3 MB gzip, lists bundle 17.5 MB gzip, servers 8.7 MB, lookup 2.6 MB, feed 0.6 MB, 1,561 new list versions 8.9 MB) | about 510 MB |
| Growth per month (one scan a day) | about 1.55 GB | about 15.5 GB |
| Backfill of the data branch (53 scans) | about 1.75 GB and 73,500 objects, once | n/a |
| Writes per month (one per object, plus the pointer) | about 47,000 | about 470,000 |
| Reads per month by the uploader (a HEAD per object) | about 47,000 | about 470,000 |
| Storage billed after 12 months | about 10 GB → **$0.16 a month** (about $0.60 for the first year in all) | about 178 GB → **$2.67 a month** (about $17 for the first year) |
| Operations billed | none: well inside the free tier | none: still inside the free tier |

Reads by the public go through Cloudflare's cache, so most never reach R2. Even uncached, ten million reads a month are free, and each million after that costs $0.36. Nothing is ever deleted (decision 2), so storage only grows. At today's rate the bucket passes 100 GB, the point to look at retention again, in about five years; at ten times today's size, in about six months.

## Rollback

- **Phase 1** changes nothing that runs: the new commands are not called by any workflow. Reverting this change removes them.
- **Phase 2A, dual-write.** Over: since the switch nothing reads `RADAR_UPLOAD`, so changing it stops nothing. To stop scans and uploads now, disable the workflow (Actions → Track → ⋯ → Disable workflow, or `gh workflow disable track.yml`), and enable it again to go on. What was uploaded stays in the bucket.
- **Phase 2B, the switch.** Reverting it does not bring Radar back by itself: the tracker would commit to the `data` branch again, and GitHub would refuse the push as it did from 24 December, so the fallback below would be needed too. The old workflow also uploads only while `RADAR_UPLOAD` is `on`. The branch would resume from its frozen state. The scans made in between stay in R2, but `restore` rebuilds only the latest one, so the branch could take up from there and would never hold the others. A run that goes wrong after the switch is safer to fix forward. A failed job leaves `latest.json` naming the last good scan, and a bad scan is withdrawn (below).
- **Phase 2, the site.** Keep the site's archive reader behind a switch for the first week, so the site can go back to the `data` branch by changing one setting.
- **A bad scan was published.** Its objects stay (the lock keeps them), but readers follow `latest.json`, which the lock does not cover. Withdraw the scan in `latest.json`, with an account admin's credentials:
  1. Download `latest.json`.
  2. Move the bad id from `scans` to `withdrawn`, and set `scan` and `record` to the newest scan left.
  3. Upload it, for example with `npx wrangler r2 object put radar/latest.json --file=latest.json --content-type=application/json --cache-control="public, max-age=60" --remote`.
  4. Purge `https://data.stackduke.com/latest.json` from Cloudflare's cache.

  Every upload keeps `withdrawn` as it found it. A withdrawn scan is never listed or made current again, and a re-run of its upload is refused before anything is sent. Removing a scan's objects (a takedown, or something that should never have been published) means removing the lock rule first. That is a deliberate, manual step for an account admin, and the rule goes back straight after.

## Fallback if phase 2 slips past 5 December

Have this ready to apply by about 8 December, so it can ship before the push fails around 15 December. Shard `endpoints.jsonl` in the `data` branch by the first hex digit of the endpoint id (16 files of about 4 MB each), and teach the tracker and the site's build to read the shards. Sharding by month was considered, but `endpoints.jsonl` is today's state, rewritten whole each day, not a log: a month's file would still hold every endpoint. Shards keep the push working for many months, but do not stop the history from growing, so they are a stopgap only.

## Phase 2: the workflow change

It went in two steps, so the data branch stayed the record until the bucket had been shown to work.

### Phase 2A: dual-write (applied from 27 November 2026 until the switch)

As it was while dual-write ran. The Track workflow starts from the data branch and commits to it exactly as before. After signing, a new `upload` job also publishes the scan to `radar`:

- **`track`** commits the scan as before. While `RADAR_UPLOAD` is `on`, it then hands the committed folder on as the artifact `scan` (without `.git`, with `.gitattributes`), after "Tell a person about sign-ins" and within ten minutes. `upload-artifact` follows links and the artifact is public, so a folder holding any link (outside `.git`) is not handed on. It holds no R2 key and no OIDC token. If the hand-off fails or is cut off, the step is allowed to fail, the commit stands, and the upload job fails for want of the artifact.
- **`sign`** and **`publish-signature`** are unchanged: the signature is checked against the data commit, then committed to the data branch.
- **`upload`** needs `track` and `sign`, and runs only on `main`, only when signing succeeded, and only when the repository variable `RADAR_UPLOAD` is `on`. It checks out the scanner from the run's own commit, downloads `scan` and `manifest-signature` outside the checkout, copies the one signature file into the scan, and runs `publish --require-signature --bucket=radar`. That checks the signature, the folder's digest, every file's sha256 and the privacy rules before anything is sent.
- **Failure.** Nothing waits on `upload`. A failed upload leaves the data branch's commit and signature as they are, and shows as a failed job in a red run. "Re-run failed jobs" runs it again from the same artifacts, which are kept 7 days (an upload refuses a scan more than 8 days old).

Permissions, by job, during dual-write (for those since the switch, see [Phase 2B](#phase-2b-the-switch-applied)):

| Job | Permissions | Secrets | Why |
| --- | --- | --- | --- |
| `track` | the workflow's `contents: write`, `issues: write` | vendor tokens, sign-in app key, notice token (as before) | commits to `data`, opens sign-in issues. No R2 key, no `id-token`. |
| `sign` | `contents: read`, `id-token: write` | none | Sigstore keyless signing; cannot push. |
| `publish-signature` | `contents: write` | none | commits the signature to `data`; no `id-token`. |
| `upload` | `contents: read` | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (environment `r2-upload`, main only) | checks out the scanner; writes to `radar`. Nothing else. |
| `backfill` (Radar backfill) | `contents: read` | the same two, same environment | reads the data branch's history; writes to `radar`. |
| `preflight` (Radar pre-flight) | `contents: read` | `R2_PREFLIGHT_ACCESS_KEY_ID`, `R2_PREFLIGHT_SECRET_ACCESS_KEY` (environment `r2-preflight`) | writes test objects to the scratch bucket `radar-preflight` only. |

`test/workflow.test.ts` pins each row as it is now: which jobs may name which keys and environments, that those jobs have only `contents: read` and run only on main, and that `track` holds no R2 key and no `id-token`.

**Order of the steps.** Each step waits on the one before it.

1. Merge 2A. The upload job is skipped: `RADAR_UPLOAD` is not set.
2. Set up the scratch bucket and run **Radar pre-flight** twice, without and then with a lock rule ([below](#before-the-first-upload-check-r2-with-a-scratch-bucket)). Remove the scratch bucket, its token and the environment.
3. Set the **bucket lock** on `radar` (setup step 7).
4. Review the backfill's dry run at the data branch's tip, and run **Radar backfill** with that SHA.
5. Set the repository variable `RADAR_UPLOAD` to `on` (Settings → Secrets and variables → Actions → Variables). It must be a repository variable, not one of the `r2-upload` environment: a job's `if` is decided before its environment applies, so an environment variable would leave the upload skipped without a word. From the next run, every scan is committed and uploaded. If a scan was committed between the backfill's SHA and this step, run the backfill again with a newer SHA before the next run: re-running writes only what is missing.
6. Let dual-write run for a few days. Check each day's upload job, that `latest.json` names the day's scan, and that `restore` rebuilds a folder whose digest matches (it prints whether it does).
7. Phase 2B.

The backfill's SHA must be a commit from before the first daily upload. A scan the upload job published has a `scan.json` with `source.kind` `track`. Backfilling the same scan from the data branch makes a different `scan.json`, so the backfill stops there, before `latest.json` moves. That is safe but needs an earlier SHA.

### Restoring the data folder

The `track` job needs the previous scan's folder to start from. A `restore` command rebuilds it from the bucket, with no key: it reads `latest.json`, then that scan's files.

- `endpoints.jsonl`, `feed.json`, `servers.json`, `lookup.json`, `registry.json` and `hosts.json` come from `snapshots/<scan>/`.
- Each line of `lists.jsonl.gz` becomes the file at its `path`, except a line about a kept-off site (by the same test the tracker and the uploader use), which is skipped (`listVerdict` in `radar-layout.ts`, which fails closed: a list whose address cannot be read is skipped too). Otherwise a vendor marked forbidden after it was published would come back each day. The tracker's sweep stays as a second guard: a list on a kept-off site that is put back is removed by the next run, before the upload.
- The file is the raw text of its `list`, as it stands in the line, followed by a newline, checked against its `sha256`. `list` is always the line's last field, so its text is everything after `"list":` but the closing `}`. It is taken as it is, not parsed and written out again, which could change the bytes. Lists no endpoint names are in the bundle too, so every list comes back.
- `manifest.json` and `manifest.sigstore.json` come from `scans/<scan>/`.
- `.gitattributes` is written from the scanner's own constant (`dataAttributes` in `track.ts`). It is the same in every scan, so it needs no copy in the bucket.
- So that this always works, the planner refuses a list file that is not exactly one line of JSON and a newline (no CRLF, no byte-order mark, no space around it): it could never be rebuilt from its line. Every list on the data branch today is in that shape.
- Everything is downloaded and checked against `scan.json` (each file's sha256 and size), and every list against its own sha256, before anything is written. It writes only into a new or empty folder, and refuses a list path outside `lists/`.
- A request answered 429 or 5xx, or whose connection fails or times out, is sent again, up to 5 attempts in all.

`node src/radar-cli.ts restore --from=https://data.stackduke.com --to=<folder>` (`src/radar-restore.ts`) does this.

**What the tracker starts from is authenticated.** `scan.json` comes from the same bucket as the files, so matching it shows only that they belong together, not who wrote them. The Track workflow runs `restore --require-signature`, which writes nothing, so that there is no scan, unless:

- the manifest's signature verifies with cosign: this repository's Track workflow on `main`, at the scanner commit the manifest names;
- the manifest is of the scan `latest.json` names;
- every file it lists is there with its sha256;
- the whole folder has its digest. The lists about to be skipped are counted in, so a vendor kept off since that scan does not stop the next one.

Whatever is signed, and without the option too, `restore` refuses an endpoint record whose id is not its address's, or whose `file` is not its own list (`lists/<xx>/<host>-<id>.json`). The scan reads, rewrites and removes the file a record names. Pointed at the private data beside the folder, it would have published a private server's tool names as a public server's changes. The scan checks again by itself that no record names a file outside `lists/`, and no path it uses can leave the data folder.

The restored folder then digests to the previous manifest's `tree`, so the scan's own check of the previous scan passes, with three exceptions:

- **The first restored run.** `restore` counts the missing README's sha256 in for this one scan, known by the sha256 of its manifest, so its signature and every other file are checked like any other scan's (they verified on 26 December 2026). The folder itself is one file short. The data branch's `README.md` was part of the last git scan's `tree` and is not restored, so that run records an unclean start once. Every later manifest is made from a restored folder, so the runs after it are clean.
- **A list was skipped.** The run after a vendor becomes kept off starts from a folder without its lists, so it records an unclean start once too.
- **Evidence.** The bucket keeps evidence by content hash, not by its path in the folder. Before the tracker writes evidence into the data folder, either keep it outside the folder that `tree` covers, or record each file's path in `scan.json` so `restore` can put it back.

### Phase 2B: the switch (applied)

The workflow is [`.github/workflows/track.yml`](../../.github/workflows/track.yml). What changed from 2A:

- **`track`:** "Restore the latest scan" (`restore --from=https://data.stackduke.com --to=tracker-data --require-signature`) takes the place of the data branch's checkout, after the sign-in steps, so an outage of the bucket cannot cost those. "Commit what changed" is gone, and with it the job's `contents: write`. The hand-off ("Hand the scan on") runs whenever the scan succeeded on `main`, and its success is the job's output (`scanned`), in place of the data commit.
- **`sign`:** takes the folder from the `scan` artifact. `check-before-signing --folder-only` checks that the manifest is this run's, that the folder matches it, and that nothing in it is outside what a scan leaves: no signature, no `.git`, no README, no `watched/`, no link, no other file. **One protection of the git check has no counterpart.** It compared the scan's commit with the one before, so it refused a file the scan had changed or removed without listing it. Here there is nothing to compare: a file changed during the scan by something other than the tracker, before the manifest was written, is part of the digest the scan makes, and is signed as if it had been there. What stands in its way is that the folder was a signed scan's when the scan began, and that only the tracker's own code runs in between.
- **`publish-signature`** is gone. **`upload`** and the hand-off no longer depend on `RADAR_UPLOAD`; the variable can be deleted.
- **The data branch** gets its last commit by hand: a README pointing to `https://data.stackduke.com` and [../data-layout.md](../data-layout.md) (decision 6, setup step 9). It is then frozen: never rewritten, never deleted (the ruleset "Protect data history" blocks both).

| Job | Permissions | Secrets |
| --- | --- | --- |
| `track` | `contents: read`, `issues: write` | vendor tokens, sign-in app key, notice token. No R2 key, no `id-token`. |
| `sign` | `contents: read`, `id-token: write` | none |
| `upload` | `contents: read` | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (environment `r2-upload`, main only) |

Four things the plan did not spell out, settled when it was applied:

- **No scan without a restore.** The scan step runs even when a step before it failed, so that a lost sign-in does not cost a day. After a failed restore that would mean a scan from an empty folder, signed and published as the newest, with no history. So the scan runs only if the restore succeeded.
- **The hand-off may not fail quietly.** In 2A the commit stood whatever happened to the artifact. Now the artifact is the scan's only copy until it is published, so a failure there fails the run, and a re-run replaces the artifact of the attempt before it.
- **The public scan does not wait for the private data's commit.** That wait kept a server's history from leaving the public data before it reached the private repository. No published scan can hold such a server, so there is nothing left to lose.
- **No `?` in a list's file name.** `upload-artifact` refuses a whole folder for one such name, and the tracker wrote `?` for an odd character in a host, such as `_`. The registry already lists 18 such hosts. None has listed tools yet, but the first to do so would have stopped every scan. It is `_` now.

**Gaps.** The first scan after the switch starts from 18 December. The uploader's limit of 8 days counts from the start of the scan being published, not from the scan before it, so a gap of any length does not stop it. The same holds later: a day whose run failed is a day with no scan, and the next scan starts from the last one published.

**A scan published late.** When `sign` or `upload` failed, re-running that one job publishes the run's scan from its artifacts, while they last (7 days). "Re-run failed jobs" does the same only when `track` is green. When `track` is red as well, for a lost sign-in say, it scans again, and the new scan takes the artifact's place. If a newer scan was published in the meantime, the late one is listed in `latest.json` and `scan` stays where it is. The newer scan did not start from it, so changes seen only in the late scan are in that scan's files alone.

**Order at go-live.** Each step waits on the one before it.

1. Merge this change to `main`.
2. Run Track by hand once (Actions → Track → Run workflow, from `main`). It is good when all three jobs pass, `latest.json` names the new scan, and the scan's `manifest.json` says `"previous": { "verified": false, "reason": "folder changed since that scan", "run": "50277555304", … }`.
3. In Cloudflare, add the build variable `RADAR_DATA_SOURCE` = `r2` to the Worker `stackduke-web` (Settings → Build → Variables and secrets).
4. Merge the change of `RADAR_DATA_SOURCE` from `git` to `r2` in stackduke-web's `wrangler.jsonc`. That starts a build, so the pages and the Worker switch together, onto the new scan.
5. Check that the pages and `/api/tracker` show the same scan, the new one: the build log names it (`[tracker] scan <id> from https://data.stackduke.com`), and `/api/tracker` answers its `generatedAt`, without `X-Radar-Stale-Since`.
6. Commit the data branch's last README.
7. After the next daily run, check that its manifest says `previous.verified: true`. Then delete the variable `RADAR_UPLOAD`.

**Other readers of the data branch.** They keep working on the branch as it was on 18 December, and show nothing newer until they are changed:

- Radar's MCP connector (`apps/radar-mcp` in stackduke-platform) reads `feed.json` from the branch. It is being changed separately.
- `src/history.ts` in stackduke-intelligence, an internal report tool, reads the branch's history. It stays on the frozen branch for now.

### The backfill job

It runs once, before the switch, from its own workflow file, and it reads the data branch only. It has its own concurrency group (`radar-backfill`), so dispatching it twice can never cancel a pending daily scan; running alongside a scan is safe, since every key but `latest.json` is create-only and `latest.json` is replaced only if unchanged. Run it before `RADAR_UPLOAD` is on, as the order above says, and the two never upload at the same time. Whatever it publishes stays for good, so it publishes exactly what was reviewed:
- **Pinned commit.** It takes the data branch's commit as an input. Use the SHA whose dry run (`backfill --repo=<checkout> --ref=<sha> --dry-run`) was reviewed, not the branch's moving tip. The job checks that the commit is on the data branch.
- **Checked manifests.** A scan with a manifest is checked as `publish` checks a folder: its files against the manifest, and its signature with cosign when it has one. So `signed` in `scan.json` means the signature verified, here as for daily scans. A scan that does not verify stops the backfill.
- **No future dates.** A scan dated in the future is refused, as `publish` refuses it.

The workflow is `.github/workflows/radar-backfill.yml`. Its first step refuses any input that is not a full 40-character lowercase SHA, before anything is checked out, and the input reaches each script through the environment, never pasted into it. The next step checks that the commit is on the data branch (`git merge-base --is-ancestor`). It runs only from `main`, in the environment `r2-upload`.

Planning takes about three minutes, and it writes about 73,500 objects. Running it again writes nothing new. Run it before the first daily upload, with the data branch's tip (step 4 of the order above). A scan committed after that SHA but before the first upload needs the backfill again, from a newer reviewed SHA, which is safe. A SHA that takes in scans the upload job already published stops the backfill (above).

### When a vendor becomes forbidden

When someone reads a vendor's terms and they forbid publishing about its service:

1. **Mark it in the catalog:** `"forbidden": true`, the reason, and in `sites` any other domain that is clearly the vendor's own.
2. **New scans clean themselves, from the next run on.**
   - The tracker stops checking every address on those sites.
   - It drops their endpoint records with their saved lists, removes any other saved list about them, and drops their hosts from `hosts.json`.
   - `restore` (phase 2) skips their lists.
   - The uploader refuses any scan that still holds something about them, so a slip stops the upload rather than publishing.
3. **What is already published stays.** Earlier scans under `snapshots/`, and their list versions under `lists/`, keep what they held, and the bucket lock keeps them. The vendor's records sit inside whole-day files (`endpoints.jsonl.gz`, `lists.jsonl.gz`, `servers.json`, `lookup.json`), so they cannot be cut out without removing those days.
4. **If they must go, an account admin decides.** There are two tools, and they do different things:
   - **`withdrawn` in `latest.json`** hides whole scans from readers who follow the pointer. The files are still there at their addresses.
   - **Lifting the lock** removes files for real. Remove the lock rule, delete the affected objects (that day's snapshot files, and the vendor's `lists/<endpoint-id>/` versions), and put the rule back straight away. Then withdraw those scans in `latest.json`, so the pointer names no scan whose files are gone.

Third-party servers for a forbidden vendor (another company's gateway on its own domain) are not the vendor's site and stay published. Anonymous records of servers tracked privately (an address that answered "sign-in required", with no tool details) are public registry endpoints and stay published too.

### Before the first upload: check R2 with a scratch bucket

The uploader relies on four things that Cloudflare's S3 compatibility page does not fully confirm. Check them once, in a throwaway bucket with its own token, before phase 2 runs:

1. A `PUT` with `Content-Type`, `Cache-Control` and `x-amz-meta-source-sha256` comes back with all three on `HEAD`. If the metadata is dropped, every re-run stops with "different content": that fails safe, but re-runs become impossible.
2. A `PUT` with `If-None-Match: *` to a key already there answers 412 and leaves the object as it was.
3. A `PUT` of `latest.json` with `If-Match` and a stale ETag answers 412. With the current ETag (as `GET` returns it, quotes included), it succeeds.
4. With a lock rule on the scratch bucket, a create-only `PUT` to a locked key answers 409 `ObjectLockedByBucketPolicy`. The uploader treats that like a 412.

The workflow **Radar pre-flight** (`.github/workflows/radar-preflight.yml`) checks all four against the scratch bucket `radar-preflight`, with a token for that bucket only, from its own environment `r2-preflight`. `radar` is never named, and the `preflight` command refuses it. It runs two things:

- `node src/radar-cli.ts preflight --bucket=radar-preflight [--expect-lock]` (`src/radar-preflight.ts`) drives the uploader's own store code and checks R2's answers: the three headers kept on `HEAD` (1); a create-only `PUT` to a key already there answering 412, or 409 under a lock, with the object left as it was (2, 4); `latest.json` answering 412 to `If-None-Match: *` once it exists and to a stale `If-Match`, and taking the current ETag as `GET` returned it (3).
- `publish --require-signature --bucket=radar-preflight` on the data branch's latest signed scan, run twice: the uploader end to end, as the daily job runs it. The second run must write 0 objects.

Steps for an account admin:

1. **Scratch bucket:** R2 → Create bucket `radar-preflight`, location ENAM, Standard storage, public access off. No custom domain, no `r2.dev` URL.
2. **Its token:** R2 → Manage API tokens → Create Account API token, permission **Object Read & Write**, applied to the bucket `radar-preflight` only. Note the Access Key ID and Secret Access Key.
3. **GitHub Environment** `r2-preflight` on Stackduke/mcp-scanner (Settings → Environments → New environment). Deployment branches and tags: selected branches, `main` only. Environment secrets `R2_PREFLIGHT_ACCESS_KEY_ID` and `R2_PREFLIGHT_SECRET_ACCESS_KEY` (from step 2), and the environment variable `R2_ACCOUNT_ID` (the same account id as in `r2-upload`). No required reviewers.
4. **First run:** Actions → Radar pre-flight → Run workflow, from `main`, with "lock" unticked. Every line must say `ok`, and the second upload must write 0 objects.
5. **Lock the scratch bucket:** `npx wrangler r2 bucket lock add radar-preflight keep-scans scans/ --retention-indefinite` (or bucket → Settings → Bucket lock rules).
6. **Second run:** Run workflow again with "lock" ticked. The create-only `PUT` must now answer 409.
7. **Clean up:** remove the lock rule (`npx wrangler r2 bucket lock remove radar-preflight --id keep-scans`, or in the dashboard). A bucket cannot be emptied while one is set. Then empty and delete `radar-preflight`, delete its token, and delete the environment `r2-preflight`. The workflow file can stay: without the environment's secrets it fails at once.

If any check fails, do not set `RADAR_UPLOAD`. The failing line says what R2 answered.

## Setup (done by a person, in Cloudflare and GitHub)

1. **Bucket** `radar` in the Stackduke account, location ENAM, Standard storage, public access off. (Done.)
2. **API token:** R2 → Manage API tokens → Create Account API token, permission **Object Read & Write**, applied to the bucket `radar` only. An account token outlives any one person's user. (Done.)
3. **GitHub Environment** `r2-upload` on Stackduke/mcp-scanner, deployment branches limited to `main`, with secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, and the variable `R2_ACCOUNT_ID` (the account id; the endpoint is `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`). No required reviewers: the upload runs unattended each day. (Done.)
4. **Custom domain:** bucket → Settings → Custom Domains → Connect Domain → `data.stackduke.com`. Leave the `r2.dev` development URL disabled: it is rate-limited and not cached. (Done.)
5. **Cache rule** for the zone `stackduke.com`: when the hostname is `data.stackduke.com`, eligible for cache, Edge TTL "use the origin's Cache-Control", Browser TTL "respect origin". Without it Cloudflare does not cache JSON. Smart Tiered Cache is optional.
6. **CORS** on the bucket (Settings → CORS policy):

   ```json
   [{ "AllowedOrigins": ["*"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": [], "ExposeHeaders": ["ETag", "Content-Length", "Content-Type"], "MaxAgeSeconds": 86400 }]
   ```

   Any origin, because the data is public and anyone may build on it (decision 1); no credentials are involved. Purge the cache for the hostname after changing the policy.
7. **Bucket lock**, after the scratch-bucket check and before the backfill: four indefinite rules, one per immutable prefix, and none for `latest.json`.

   ```sh
   for prefix in scans/ snapshots/ lists/ evidence/; do
     npx wrangler r2 bucket lock add radar "keep-${prefix%/}" "$prefix" --retention-indefinite
   done
   ```

   What it blocks: overwriting or deleting any object under those prefixes, by the upload token, a leaked key, a lifecycle rule or an account admin, until the rule is removed (bucket → Settings → Bucket lock rules, or `wrangler r2 bucket lock remove`). That covers taking down a scan or file after it was published, too: remove the rule, delete, and put the rule back. It does not block new keys, and it does not cover `latest.json`, which every run rewrites.
8. **`RADAR_UPLOAD`,** a repository variable (Settings → Secrets and variables → Actions → Variables), set to `on` for dual-write once steps 5 to 7, the scratch-bucket check and the backfill were done. Nothing reads it since the switch, so it can be deleted.
9. **The data branch,** at the switch: commit a README pointing to `https://data.stackduke.com` and [../data-layout.md](../data-layout.md) as the branch's last commit (decision 6).
