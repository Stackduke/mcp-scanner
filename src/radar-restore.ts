import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { checkSignature, digestOf, manifestName, readManifest, runCosign, signatureName } from "./manifest.ts";
import type { Manifest, RunCosign } from "./manifest.ts";
import { isLayoutKey, layoutVersion, listVerdict, readPointer, scanIdOf, scanKey, sha256, snapshotKey } from "./radar-layout.ts";
import type { ScanRecord } from "./radar-layout.ts";
import { encodeKey, networkCode, retryWait } from "./radar-publish.ts";
import { dataAttributes } from "./track.ts";
import { isListPath, isOwnRecord } from "./tracker.ts";

/**
 * Rebuilds the tracker's data folder from the latest scan in the bucket, with no key: what the Track job starts
 * from (docs/decisions/0001-radar-storage-r2.md, "Restoring the data folder"). Everything is downloaded and checked against the scan's scan.json (each file's sha256 and
 * size) and each list against its own sha256 before anything is written, so a folder is written only from
 * files that are exactly the scan's. A list on a kept-off site, or whose address cannot be read, is skipped.
 *
 * scan.json comes from the same bucket as the files, so those checks alone do not show who wrote them. With
 * `requireSignature`, as the Track job runs it, nothing is written unless the scan's manifest is signed by the
 * repository's Track workflow on main and the files are exactly the folder it describes: whoever can write to the
 * bucket still cannot choose what the next scan starts from, beyond an older signed scan. Whether or not it is
 * asked for, a record that names another endpoint's file, or one outside lists/, stops the restore.
 */
export interface RestoreReport {
  scan: string;
  /** The data folder's own files written: endpoints.jsonl, the top files, the manifest and its signature. */
  files: number;
  lists: number;
  /** Lists left out: on a kept-off site, or with an address that cannot be read. Counted, never named. */
  skipped: number;
  /**
   * Whether the scan's files, the skipped lists and the data branch's README (below) counted in, digest to the
   * `tree` of its manifest; null when it has no manifest.
   */
  matchesManifest: boolean | null;
  /** Whether the folder written is short of the scan's: lists were skipped, or its README is not in the bucket. */
  incomplete: boolean;
  /** Whether the manifest's signature was checked, and verified. */
  verified: boolean;
}

/**
 * The last scan of the data branch, whose folder held the branch's README. The bucket has no copy of it, so its
 * sha256 is counted in here: the rest of that scan's folder is held to its signed digest like any other's. Known by
 * the sha256 of its manifest, so it can stand for no other scan.
 */
export const lastBranchScan = {
  id: "2026-12-18T103704Z",
  manifestSha256: "632c61da0e5f91462bdfe0820c99282e58cb65a851e24b8e4ef4ec489f76498b",
  readmeSha256: "df39ddaa459ee80ed51433f31883721d26ca3680f96ac3296abd993a43fc6f39",
};

/** The data folder's name for each of a scan's files in the bucket. */
const folderNames: Record<string, string> = {
  "endpoints.jsonl.gz": "endpoints.jsonl",
  "feed.json": "feed.json",
  "servers.json": "servers.json",
  "lookup.json": "lookup.json",
  "registry.json": "registry.json",
  "hosts.json": "hosts.json",
};

/** One line of lists.jsonl.gz: its fields, and the raw text of its list exactly as it stands in the line. */
export function readBundleLine(line: string, number: number): { id: string; path: string; sha256: string; text: string } {
  const where = `lists.jsonl.gz line ${number}`;
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { throw new Error(`${where} is not valid JSON.`); }
  const { id, path: listPath, sha256: hash } = (parsed ?? {}) as { id?: unknown; path?: unknown; sha256?: unknown };
  if (typeof id !== "string" || typeof listPath !== "string" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${where} is not a list line of layout ${layoutVersion}.`);
  // The planner writes every line the same way, with `list` last (radar-layout.ts): its text is what follows the
  // prefix, but the closing brace. It is taken as it is, not parsed and written out again, which could change it.
  const prefix = `{"id":${JSON.stringify(id)},"path":${JSON.stringify(listPath)},"sha256":"${hash}","list":`;
  if (!line.startsWith(prefix) || !line.endsWith("}")) throw new Error(`${where} is not a list line of layout ${layoutVersion}.`);
  return { id, path: listPath, sha256: hash, text: line.slice(prefix.length, -1) };
}

export interface RestoreOptions {
  fetchImpl?: typeof fetch;
  /** Write nothing unless the manifest's signature verifies and the files are exactly the folder it describes. */
  requireSignature?: boolean;
  /** The repository whose Track workflow must have signed it. Default Stackduke/mcp-scanner. */
  repository?: string;
  /** For tests: what runs cosign. */
  cosign?: RunCosign;
  /** For tests: the sites kept off. Default: the catalog's. */
  sites?: ReadonlySet<string>;
  /** For tests: the data branch's last scan. */
  branchScan?: typeof lastBranchScan;
  /** How often a request, or cosign, is tried, and how the waits between go. */
  retry?: { attempts?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; random?: () => number; log?: (line: string) => void };
}

/** Waits between tries: up to 1 s, 2 s, 4 s and so on, and never over 20 s, whatever Retry-After asks. */
const waits = { baseMs: 1000, capMs: 20_000 };

export async function restore(from: string, to: string, { fetchImpl = fetch, requireSignature = false, repository = "Stackduke/mcp-scanner", cosign = runCosign, sites, branchScan = lastBranchScan, retry = {} }: RestoreOptions = {}): Promise<RestoreReport> {
  const { attempts = 5, timeoutMs = 60_000, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), random = Math.random, log = (line: string) => console.error(line) } = retry;
  const base = new URL(from);
  if (!(base.protocol === "https:" || (base.protocol === "http:" && base.hostname === "127.0.0.1")) || base.pathname !== "/" || base.search || base.username) throw new Error("--from must be an https origin, such as https://data.stackduke.com.");
  // Never mixed with files already there: the folder must be new, or empty.
  const existing = await readdir(to).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  if (existing.length) throw new Error(`${to} is not empty; restore writes only into a new or empty folder.`);

  const get = async (key: string): Promise<Buffer | null> => {
    if (!isLayoutKey(key)) throw new Error(`Not a key of the layout: ${key}`);
    for (let attempt = 1; ; attempt += 1) {
      // One limit per attempt, the body included. A busy or broken answer is asked for again; any other is final.
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response | undefined, failure: string;
      try {
        response = await fetchImpl(new URL(encodeKey(key), base), { signal });
        if (response.status === 404) return null;
        if (response.ok) return Buffer.from(await response.arrayBuffer());
        failure = `answered ${response.status}`;
        if (response.status !== 429 && response.status < 500) throw new Error(`GET ${key} ${failure}.`);
      } catch (error) {
        const code = networkCode(error);
        if (!signal.aborted && !code) throw error;
        failure = `failed (${code ?? "no answer in time"})`;
      }
      if (attempt >= attempts) throw new Error(`GET ${key} ${failure} on the last of ${attempts} attempts, so nothing was restored.`);
      const wait = retryWait(response?.headers.get("retry-after") ?? null, attempt, new Date(), { ...waits, random });
      await response?.body?.cancel().catch(() => undefined);
      log(`GET ${key} ${failure}; attempt ${attempt} of ${attempts}, trying again in ${(wait / 1000).toFixed(1)} s.`);
      await sleep(wait);
    }
  };
  const must = async (key: string) => (await get(key)) ?? (() => { throw new Error(`${key} is not in the bucket.`); })();

  const pointer = readPointer(await get("latest.json"));
  if (!pointer) throw new Error("There is no latest.json: the bucket holds no scan to restore.");
  let record: ScanRecord;
  try { record = JSON.parse((await must(pointer.record)).toString("utf8")) as ScanRecord; } catch (error) { throw error instanceof SyntaxError ? new Error(`${pointer.record} is not valid JSON.`) : error; }
  if (record?.layout !== layoutVersion || record.id !== pointer.scan || pointer.record !== scanKey(record.id, "scan.json") || !Array.isArray(record.files)) throw new Error(`${pointer.record} is not the layout ${layoutVersion} record of scan ${pointer.scan}.`);
  // Evidence is kept by content hash, not by its path in the folder, so it cannot be put back yet.
  if (Array.isArray(record.evidence) && record.evidence.length) throw new Error(`Scan ${record.id} has evidence, which restore cannot put back in the folder yet.`);

  // Every file downloaded and checked first; nothing is written unless all of it is the scan's.
  const contents = new Map<string, Buffer>();
  let bundle: Buffer | null = null;
  /** Where a scan's file goes in the folder: its name there, "" for the list bundle, null when it has no place. */
  const placeOf = (key: unknown): string | null => {
    for (const name of [manifestName, signatureName]) if (key === scanKey(record.id, name)) return name;
    if (key === snapshotKey(record.id, "lists.jsonl.gz")) return "";
    for (const [name, folderName] of Object.entries(folderNames)) if (key === snapshotKey(record.id, name)) return folderName;
    return null;
  };
  for (const file of record.files) {
    const folderName = placeOf(file?.key);
    if (folderName === null) throw new Error(`${pointer.record} names a file restore has no place for.`);
    const key = file.key;
    const body = await must(key);
    let content: Buffer;
    try { content = key.endsWith(".gz") ? gunzipSync(body) : body; } catch { throw new Error(`${key} is not gzip.`); }
    if (sha256(content) !== file.sha256 || content.length !== file.bytes) throw new Error(`${key} does not match its sha256 in ${pointer.record}.`);
    if (folderName === "") bundle = content;
    else contents.set(folderName, content);
  }
  if (!contents.has("endpoints.jsonl") || bundle === null) throw new Error(`Scan ${record.id} has no endpoints.jsonl.gz or lists.jsonl.gz.`);

  // The scan reads, rewrites and removes the file each record names, so none may name another's, or one elsewhere.
  (contents.get("endpoints.jsonl") as Buffer).toString("utf8").split("\n").forEach((line, index) => {
    if (!line) return;
    let record: unknown;
    try { record = JSON.parse(line); } catch { record = null; }
    if (!isOwnRecord(record)) throw new Error(`endpoints.jsonl line ${index + 1} is not a record the tracker writes: its id is not its address's, or its list is not its own.`);
  });

  /** The scan's whole folder, the lists skipped below included: what its manifest describes. */
  const whole = new Map<string, { sha256: string; bytes: number }>([[".gitattributes", { sha256: sha256(dataAttributes), bytes: Buffer.byteLength(dataAttributes) }]]);
  for (const [name, bytes] of contents) if (name !== manifestName && name !== signatureName) whole.set(name, { sha256: sha256(bytes), bytes: bytes.length });

  const lists = new Map<string, string>();
  let skipped = 0;
  bundle.toString("utf8").split("\n").forEach((line, index) => {
    if (!line) return;
    const { path: listPath, sha256: hash, text } = readBundleLine(line, index + 1);
    if (!isListPath(listPath) || whole.has(listPath)) throw new Error(`lists.jsonl.gz line ${index + 1} has a path restore does not take.`);
    const bytes = `${text}\n`;
    if (sha256(bytes) !== hash) throw new Error(`lists.jsonl.gz line ${index + 1} does not match its sha256.`);
    whole.set(listPath, { sha256: hash, bytes: Buffer.byteLength(bytes) });
    // As the tracker sweeps them and the uploader refuses them: a vendor kept off since this scan stays off.
    if (listVerdict(listPath, bytes, sites) !== "public") { skipped += 1; return; }
    lists.set(listPath, bytes);
  });

  const manifestBytes = contents.get(manifestName);
  const parsed = manifestBytes ? readManifest((() => { try { return JSON.parse(manifestBytes.toString("utf8")) as unknown; } catch { return null; } })()) : null;
  const manifest = parsed && typeof parsed !== "string" ? parsed : null;
  const lacksReadme = record.id === branchScan.id && manifestBytes !== undefined && sha256(manifestBytes) === branchScan.manifestSha256;
  const described = [...whole].map(([path_, file]) => ({ path: path_, sha256: file.sha256 }));
  if (lacksReadme) described.push({ path: "README.md", sha256: branchScan.readmeSha256 });
  const matchesManifest = manifest ? digestOf(described) === manifest.tree.sha256 : null;
  if (requireSignature) {
    const refused = (why: string) => new Error(`Scan ${record.id} is not shown to come from the tracker, so nothing was restored: ${why}`);
    if (!manifest) throw refused(manifestBytes ? "its manifest cannot be read." : "it has no manifest.");
    if (scanIdOf(manifest.scanStartedAt) !== record.id) throw refused("its manifest is of another scan.");
    if (!manifest.files.every((file) => whole.get(file.path)?.sha256 === file.sha256 && whole.get(file.path)?.bytes === file.bytes)) throw refused("a file its manifest lists is missing or different.");
    if (!matchesManifest) throw refused("its files are not the folder its manifest describes.");
    await verifySignature(manifest);
  }

  /** The signature over the very bytes checked above, from a folder of its own. A failure is tried again: cosign reads Sigstore's keys over the network. */
  async function verifySignature(signed: Manifest): Promise<void> {
    const signature = contents.get(signatureName);
    if (!signature) throw new Error(`Scan ${record.id} is not signed, so nothing was restored.`);
    const apart = await mkdtemp(path.join(tmpdir(), "restore-"));
    try {
      const manifestFile = path.join(apart, manifestName), bundleFile = path.join(apart, signatureName);
      await writeFile(manifestFile, manifestBytes as Buffer);
      await writeFile(bundleFile, signature);
      for (let attempt = 1; ; attempt += 1) {
        const result = await checkSignature(signed, manifestFile, bundleFile, repository, cosign);
        if (result.problems.length === 0) return;
        if (result.signature !== "failed" || attempt >= Math.min(3, attempts)) throw new Error(`Scan ${record.id} is not shown to come from the tracker, so nothing was restored: ${result.problems.join(" ")}`);
        await sleep(retryWait(null, attempt, new Date(), { ...waits, random }));
      }
    } finally { await rm(apart, { recursive: true, force: true }); }
  }

  await mkdir(to, { recursive: true });
  const write = async (relative: string, bytes: Buffer | string) => {
    await mkdir(path.dirname(path.join(to, relative)), { recursive: true });
    await writeFile(path.join(to, relative), bytes, { flag: "wx" });
  };
  for (const [name, bytes] of contents) await write(name, bytes);
  for (const [listPath, bytes] of lists) await write(listPath, bytes);
  // The scanner's own constant, the same in every scan, so the bucket keeps no copy.
  await write(".gitattributes", dataAttributes);

  return { scan: record.id, files: contents.size, lists: lists.size, skipped, matchesManifest, incomplete: skipped > 0 || lacksReadme, verified: requireSignature };
}
