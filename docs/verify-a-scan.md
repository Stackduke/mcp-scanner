# How to verify a tracker scan

Each daily scan is published at `https://data.stackduke.com` ([data-layout.md](data-layout.md)), with two files about the scan itself under `scans/<scan-id>/`:

- `manifest.json` holds:
  - `tree`: a digest of every file in the folder;
  - `files`: the full sha256 and size of each file the scan wrote, as a record of what changed;
  - the method version ([METHOD.md](METHOD.md)), the scanner's commit, the workflow run's ID, and when the registry was read;
  - `previous`: whether the folder the scan started from was exactly the previous scan's, as signed.
- `manifest.sigstore.json`: a [Sigstore](https://www.sigstore.dev/) bundle signing `manifest.json`. It holds the signature, a short-lived certificate for the GitHub identity of the workflow that signed it, and the proof that the signature was logged in Sigstore's public transparency log (Rekor).

No key is stored anywhere. The workflow proves who it is to Sigstore with a GitHub OIDC token, and Sigstore issues a certificate for that identity that lasts ten minutes.

The signature is made by the workflow's `sign` job. Its `upload` job checks the signature and the whole folder before it publishes anything, so a daily scan is never published unsigned.

Scans up to 18 December 2026 are also on this repository's `data` branch, now frozen ([below](#scans-on-the-data-branch)).

## What a passing check shows

`verify-manifest` ends with `OK` only when all of these hold:

1. **Every file in the folder is exactly as that scan left it.** This covers files the scan wrote and files it did not touch. Changing, adding or removing any file, whichever scan wrote it, makes the folder's digest differ from `tree` in the manifest.
2. **The manifest was signed by this repository's `track.yml` workflow on `main`,** at the scanner commit the manifest names, and the signing was logged publicly at that time.
3. **That scan started from the previous scan's signed folder, unchanged.** Before it changes anything, each scan checks the folder it starts from against the previous signed manifest, and records the answer, signed, in `previous`.

   Since the scans start from the bucket, the check comes in two steps. A scan whose signature does not verify, or whose files are not exactly the ones signed, is not started from at all, so that day has no scan. The scan then checks the restored folder itself. If it differs, it records `"verified": false` with a reason, and every check of that scan fails. Without this step, the next scan would hash the edited file and sign it as its own.

What it does **not** show:

- **That this is the latest scan.** An older scan, with its manifest and signature, stays validly signed. Someone could hand you one, or point `latest.json` at one. Check that the scan date and run ID printed are the ones you expect. `https://data.stackduke.com/latest.json` lists every published scan, newest first. The repository's Actions history is no complete list: runs of December 2026 are missing from it. `verify-manifest` adds a note when a scan is two or more days old.
- **That no file was ever changed outside the tracker in the past.** Point 3 checks one step back. An edit made before an earlier scan is recorded in that scan's manifest (`previous.verified: false`), not in today's. Each manifest's `previous.run` and `previous.manifestSha256` name the scan before it, so the chain can be followed back through `scans/<scan-id>/manifest.json`.
- **That the code at that commit was reviewed.** The signature names a commit on `main`. Its value depends on what can reach `main`, and the commit is public, so anyone can read it.
- **That the scanner read each server correctly.** The method version says which rules were used, and [METHOD.md](METHOD.md) describes them.

The very first signed scan has no signed scan before it, so its own check fails on point 3 (`previous.reason: "no manifest"`). So did a scan that followed a day whose signature was not committed (`"not signed"`: the scan of 18 December 2026, for one), while scans started from the data branch. The next scan after a clean signed one passes again.

The first scan after 18 December 2026 fails on point 3 as well, once, with `"folder changed since that scan"`: it started from a folder restored from the bucket, which lacks the data branch's `README.md`. The same happens once after a vendor is kept off, since its lists are left out.

Anything in the data folder that is not a plain file, a link for example, is never followed. A scan removes it before it writes anything, and records an unclean start (`"folder changed since that scan"`).

## With the scanner (recommended)

You need Node 22.18 or later and [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) v3 or later (the workflow signs with v3.1.4).

```sh
git clone https://github.com/Stackduke/mcp-scanner.git
cd mcp-scanner
node src/radar-cli.ts restore --from=https://data.stackduke.com --to=tracker-data --require-signature
npm run scan -- verify-manifest --data=tracker-data
```

`restore` rebuilds the folder of the latest scan from the bucket, and writes it only if the signature verifies and the files are exactly the ones signed. If it skipped a list (a vendor whose terms have since been found to forbid publishing about it), the folder no longer matches, and the check says so.

`verify-manifest` prints the run, the scanner commit and the method version. It then checks the whole folder, and each file the scan wrote, against the manifest, and has cosign check the signature. It exits 0 only if every check passes.

- `--hashes-only` skips the signature, and the output then says the signature was not checked.
- `--repo=owner/name` checks a fork's own workflow instead.
- `--this-scan-only` leaves out point 3. The workflow's upload checks a scan this way, so that one which recorded an unclean start is still published.

## By hand, with cosign and sha256sum only

In a restored folder:

```sh
cd tracker-data
COMMIT=$(jq -r .scanner.commit manifest.json)
cosign verify-blob manifest.json \
  --bundle manifest.sigstore.json \
  --certificate-identity "https://github.com/Stackduke/mcp-scanner/.github/workflows/track.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  --certificate-github-workflow-sha "$COMMIT"
# The folder's digest: sha256sum of every file but the manifest, its signature and .git/, sorted by path bytes.
find . -path ./.git -prune -o -type f -print | sed 's|^\./||' | grep -vxE 'manifest\.json|manifest\.sigstore\.json' \
  | LC_ALL=C sort | xargs -d '\n' sha256sum | sha256sum | cut -d' ' -f1
jq -r .tree.sha256 manifest.json   # must print the same digest
jq .previous manifest.json         # "verified" must be true
```

`cosign verify-blob` must print `Verified OK`. The two digests must be the same. `previous.verified` must be `true`.

For any earlier scan, the signature can be checked without a folder. Take `manifest.json` and `manifest.sigstore.json` from `https://data.stackduke.com/scans/<scan-id>/` (`latest.json` lists every id), and run the `cosign` command above on them. Then compare the sha256 of each file you use with the one in `manifest.json`.

## Scans on the data branch

Scans from 26 November to 18 December 2026 can also be checked from git, each as it was committed. A scan's own commit has an unsigned manifest, and the commit after it has the signature. The scan of 17 December has none there: only the bucket has its signature (`scans/2026-12-17T110018Z/manifest.sigstore.json`).

```sh
git clone --branch data --single-branch https://github.com/Stackduke/mcp-scanner.git data-branch
```

To check every signed scan, from the newest back:

```sh
for commit in $(git -C data-branch log --format=%H --diff-filter=A -- manifest.sigstore.json); do
  git -C data-branch checkout -q "$commit"
  npm run --silent scan -- verify-manifest --data=data-branch > /dev/null || echo "Not verified: $commit"
done
git -C data-branch checkout -q data
```

This walk can only see the history the branch shows. A force push could remove the scan that recorded an edit, and the walk would not notice that it is missing. The walk is only as reliable as the ruleset on `data` that blocks force pushes and deletion. Each manifest's `previous.run` and `previous.manifestSha256` name the scan before it, so a gap can also be found by comparing them, though the walk above does not do that.

The branch's tip is not a scan's folder any more once its last README is committed, so `verify-manifest` fails there. Every signed commit before it still passes, or fails, as it did.

## Line endings on Windows

The data folder's `.gitattributes` (`* text eol=lf`) keeps every file's LF line endings as committed, on every system. That matters because hashes are of the exact bytes. The scan writes that file itself, so any scan from 26 November 2026 on has it, restored or checked out. For older commits of the data branch, or if your git ignores it, clone with `git -c core.autocrlf=false clone ...`.
