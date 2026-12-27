#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { backfillScans } from "./radar-backfill.ts";
import { planScan } from "./radar-layout.ts";
import type { ScanInput } from "./radar-layout.ts";
import type { RunCosign } from "./manifest.ts";
import { preflight } from "./radar-preflight.ts";
import { describePlan, folderStore, publish, s3Store, scanInputFromFolder } from "./radar-publish.ts";
import type { Credentials, Store } from "./radar-publish.ts";
import { restore } from "./radar-restore.ts";

/**
 * Radar's storage commands (docs/decisions/0001-radar-storage-r2.md), kept apart from cli.ts: the scan never loads them.
 * The R2 key is read from the environment, by the upload job only; the scan never holds it.
 */
const usage = `Usage:
  node src/radar-cli.ts publish --data=<scan folder> [--require-signature] <target>
      Publish one scan: the Track job's data folder, checked against its manifest.json (the whole folder's
      digest and each file's sha256). --require-signature also checks manifest.sigstore.json with cosign.
      With --bucket it is required; only --unsigned (for a scratch bucket, never radar) publishes without it.
  node src/radar-cli.ts backfill --repo=<git folder> [--ref=origin/data] <target>
      Publish every scan in the data branch's history, oldest first. Reads the repository only.
  node src/radar-cli.ts restore --from=https://data.stackduke.com --to=<new or empty folder> [--require-signature]
      Rebuild the tracker's data folder from the latest scan, with no key. Every file is checked against its
      sha256 before anything is written. Lists on kept-off sites, or with an address that cannot be read, are skipped.
      --require-signature writes nothing unless the scan's manifest is signed by the Track workflow (checked with
      cosign) and the files are exactly the folder it describes: how the Track workflow starts.
  node src/radar-cli.ts preflight --bucket=<scratch bucket> [--expect-lock] [--endpoint=<https origin>]
      Check, once, that R2 keeps the uploader's headers and honours its conditional writes. Writes test objects,
      so it refuses the bucket radar. --expect-lock: the scratch bucket has a lock rule on scans/.

  The target, exactly one of:
  --dry-run              Print what would be written. Reads no bucket, writes nothing.
  --to-folder=<dir>      Write the layout to a local folder, each key as a path.
  --bucket=<name>        Upload to that R2 bucket (radar), at https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com,
                         with R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY. --endpoint=<https origin> overrides the address.

  Every key but latest.json is written only if absent; one already there with other content stops the run.
  latest.json is written last, and only if no other run changed it since it was read (then it is read again).
  Nothing about a server tracked privately is ever published.`;

export interface RadarDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: () => Date;
  /** For tests: what runs cosign when a signature is required. */
  cosign?: RunCosign;
}

export async function radarMain(argv: string[], { env = process.env, fetchImpl = fetch, log = console.log, now = () => new Date(), cosign }: RadarDeps = {}): Promise<number> {
  const [command, ...flags] = argv;
  const given = new Map<string, string>();
  for (const flag of flags) {
    const match = /^--(data|repo|ref|to-folder|bucket|endpoint|from|to)=(.+)$|^--(dry-run|require-signature|unsigned|expect-lock)$/.exec(flag);
    const name = match?.[1] ?? match?.[3];
    if (!name || given.has(name)) { log(usage); return 2; }
    given.set(name, match?.[2] ?? "");
  }
  // Signatures must be by this repository's Track workflow: in a workflow run, the repository it runs in.
  const repository = /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "") ? env.GITHUB_REPOSITORY : undefined;
  /** The bucket's address and the key from the environment, or null (said in the log) when either is missing. */
  const bucketAccess = (): { endpoint: string; credentials: Credentials } | null => {
    const account = env.R2_ACCOUNT_ID ?? "";
    const endpoint = given.get("endpoint") ?? (/^[0-9a-f]{32}$/.test(account) ? `https://${account}.r2.cloudflarestorage.com` : "");
    if (!endpoint) { log("Set R2_ACCOUNT_ID (the Cloudflare account id, 32 hex characters) or pass --endpoint."); return null; }
    const accessKeyId = env.R2_ACCESS_KEY_ID ?? "", secretAccessKey = env.R2_SECRET_ACCESS_KEY ?? "";
    if (!accessKeyId || !secretAccessKey) { log("Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY to upload."); return null; }
    return { endpoint, credentials: { accessKeyId, secretAccessKey } };
  };

  if (command === "restore") {
    const requireSignature = given.has("require-signature");
    if (given.size !== (requireSignature ? 3 : 2) || !given.has("from") || !given.has("to")) { log(usage); return 2; }
    const report = await restore(given.get("from") as string, given.get("to") as string, { fetchImpl, requireSignature, ...(repository ? { repository } : {}), ...(cosign ? { cosign } : {}), retry: { log } });
    // Counted, never named: a list's path names its host.
    log(`Restored scan ${report.scan}: ${report.files} files and ${report.lists} lists${report.skipped ? `; ${report.skipped} lists on kept-off sites, or with an address that cannot be read, skipped` : ""}.`);
    log(report.matchesManifest === null ? "The scan has no manifest." : report.matchesManifest ? "The scan's files match the digest in its manifest." : "The scan's files do NOT match the digest in its manifest.");
    log(report.verified ? "Its signature verified: made by the repository's Track workflow on main." : "Its signature was not checked (--require-signature checks it).");
    if (report.incomplete) log("The folder is short of the scan's: a list was skipped, or it is the scan of 18 December 2026, whose README.md is not in the bucket. The next scan from it records an unclean start, once.");
    return 0;
  }
  if (command === "preflight") {
    if (!given.has("bucket") || [...given.keys()].some((name) => !["bucket", "endpoint", "expect-lock"].includes(name))) { log(usage); return 2; }
    if (given.get("bucket") === "radar") { log("The pre-flight check writes test objects, so it never runs against the bucket radar. Use a scratch bucket."); return 2; }
    const access = bucketAccess();
    if (!access) return 2;
    const result = await preflight({ ...access, bucket: given.get("bucket") as string, expectLock: given.has("expect-lock"), fetchImpl, now });
    for (const line of result.lines) log(line);
    log(result.ok ? "Every check passed." : "Some checks FAILED: do not upload to radar until they pass.");
    return result.ok ? 0 : 1;
  }
  const targets = ["dry-run", "to-folder", "bucket"].filter((name) => given.has(name));
  const allowed = command === "publish" ? ["data", "require-signature", "unsigned"] : command === "backfill" ? ["repo", "ref"] : null;
  const needed = command === "publish" ? "data" : "repo";
  if (!allowed || targets.length !== 1 || !given.has(needed) || (given.has("endpoint") && !given.has("bucket"))
    || [...given.keys()].some((name) => !allowed.includes(name) && !["dry-run", "to-folder", "bucket", "endpoint"].includes(name))) { log(usage); return 2; }

  // A scan uploaded to a bucket stays there for good, so it must be the Track workflow's, signed; --unsigned says
  // otherwise out loud, for a scratch bucket. The backfill publishes the data branch's history, which is already public.
  if (command === "publish" && given.has("unsigned") && (given.has("require-signature") || !given.has("bucket"))) { log(usage); return 2; }
  if (command === "publish" && given.has("unsigned") && given.get("bucket") === "radar") {
    log("The bucket radar never takes an unsigned scan: --unsigned is for the scratch bucket only. Use --require-signature.");
    return 2;
  }
  if (command === "publish" && given.has("bucket") && !given.has("require-signature") && !given.has("unsigned")) {
    log("Uploading to a bucket needs --require-signature (or, for a scratch bucket only, --unsigned).");
    return 2;
  }
  let store: Store | null = null;
  if (given.has("to-folder")) store = folderStore(given.get("to-folder") as string);
  if (given.has("bucket")) {
    const access = bucketAccess();
    if (!access) return 2;
    store = s3Store({ ...access, bucket: given.get("bucket") as string, fetchImpl, now, retry: { log } });
  }

  const run = async (input: ScanInput, note = "") => {
    const plan = planScan(input);
    if (!store) { log(describePlan(plan) + (note ? `\n  ${note}.` : "")); return; }
    const report = await publish(plan, store, { now });
    log(`Scan ${plan.id}: ${report.written} objects written, ${report.present} already there${note ? `; ${note}` : ""}. latest.json points at ${report.pointer.scan} (${report.pointer.scans.length} scans).`);
  };
  if (command === "publish") {
    const input = await scanInputFromFolder(given.get("data") as string, { requireSignature: given.has("require-signature"), ...(repository ? { repository } : {}), ...(cosign ? { cosign } : {}) });
    // The pointer never moves back, so a scan dated in the future would hold it for good. A scan's folder is
    // kept for a week as an artifact; anything outside that is refused.
    const startedAt = input.source.kind === "track" ? Date.parse(input.source.scanStartedAt) : NaN;
    if (!(startedAt <= now().getTime() + 10 * 60_000 && startedAt >= now().getTime() - 8 * 86_400_000)) {
      log("The scan's start time is in the future or more than 8 days ago, so it was not published.");
      return 1;
    }
    await run(input);
  } else {
    let scans = 0;
    // A scan with a manifest is checked as publish checks one, its signature with cosign, before it is planned.
    for await (const { input, leftOut } of backfillScans(given.get("repo") as string, given.get("ref") ?? "origin/data", { now, ...(repository ? { repository } : {}), ...(cosign ? { cosign } : {}) })) {
      // Counted, never named: a server tracked privately is not named in a log.
      await run(input, leftOut ? `${leftOut} records about servers tracked privately or kept off left out` : "");
      scans += 1;
    }
    log(`${scans} scans ${store ? "published" : "planned"}.`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  radarMain(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => { console.error(error instanceof Error ? error.message : "The command failed."); process.exitCode = 1; },
  );
}
