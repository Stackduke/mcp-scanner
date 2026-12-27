import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { radarMain } from "../src/radar-cli.ts";
import { PrivateDataError, evidenceKey, isLayoutKey, isPrivateRecord, listKey, listVerdict, nextPointer, planScan, scanIdOf, siteVerdict } from "../src/radar-layout.ts";
import { encodeKey, folderStore, publish, s3Store, scanInputFromFolder, signV4 } from "../src/radar-publish.ts";
import type { Store } from "../src/radar-publish.ts";
import { buildManifest, verifyManifest, writeManifest } from "../src/manifest.ts";
import type { RunCosign } from "../src/manifest.ts";
import { preflight } from "../src/radar-preflight.ts";
import { lastBranchScan, readBundleLine, restore } from "../src/radar-restore.ts";
import { dataAttributes } from "../src/track.ts";
import { signedInServers } from "../src/signed-in.ts";
import { endpointId, lookupOf } from "../src/tracker.ts";
import type { FeedServer } from "../src/tracker.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const temporary: string[] = [];
after(async () => { for (const folder of temporary) await rm(folder, { recursive: true, force: true }); });
async function folder(): Promise<string> {
  const made = await mkdtemp(path.join(tmpdir(), "radar-"));
  temporary.push(made);
  return made;
}

const urlA = "https://a.example.com/mcp";
const idA = endpointId(urlA);
const listA = `lists/${idA.slice(0, 2)}/a.example.com-${idA}.json`;
const started = "2026-11-25T14:29:08.123Z";
const scanId = "2026-11-25T142908Z";
/** A clock just after the scan, for the CLI: it refuses scans dated in the future or over a week ago. */
const soon = () => new Date("2026-11-25T15:00:00Z");

interface ScanOptions {
  extraEndpoints?: object[];
  feed?: object;
  servers?: object[];
  manifestExtra?: Record<string, string>;
  listText?: string;
  /** The scan's manifest.sigstore.json, for a published scan. */
  signature?: string;
}

/** A servers.json row as the tracker writes it. */
const serverRow = (id: string, url: string): FeedServer => ({ id, url, names: ["com.example/a"], firstSeen: started, tools: 1, kinds: { read: 1 }, lastChecked: started, lastListed: started, outcome: "listed", changesIn30Days: 0, watchIn30Days: 0 } as unknown as FeedServer);

/** A scan's data folder as the Track job leaves it: its files, and a manifest of those it wrote. */
async function writeScan(dir: string, options: ScanOptions = {}): Promise<void> {
  const servers = options.servers ?? [serverRow(idA, urlA)];
  const files: Record<string, string> = {
    "endpoints.jsonl": [{ id: idA, url: urlA, names: ["com.example/a"], firstSeen: started, inRegistry: true, checks: [`${started} L`], changes: [], file: listA }, { id: endpointId("https://b.example.com/mcp"), url: "https://b.example.com/mcp", names: [], firstSeen: started, inRegistry: true, checks: [], changes: [] }, ...(options.extraEndpoints ?? [])].map((record) => JSON.stringify(record)).join("\n") + "\n",
    [listA]: options.listText ?? `${JSON.stringify({ source: urlA, takenAt: started, tools: [{ name: "read_thing", kind: "read" }] })}\n`,
    "feed.json": `${JSON.stringify(options.feed ?? { version: 1, generatedAt: started, watched: [{ id: idA, vendor: "example", url: urlA }], changes: [] })}\n`,
    "servers.json": `${JSON.stringify(servers)}\n`,
    "lookup.json": `${JSON.stringify({ version: 1, generatedAt: started, rows: (() => { try { return lookupOf(servers as FeedServer[]); } catch { return []; } })() })}\n`,
    "registry.json": `${JSON.stringify({ readAt: started })}\n`,
    "hosts.json": `${JSON.stringify({ version: 1, hosts: { "a.example.com": { overBudgetRuns: 0 } } })}\n`,
    ...options.manifestExtra,
  };
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
    await writeFile(path.join(dir, relative), text);
  }
  // The manifest the scanner itself writes: a digest of the whole folder and the sha256 of each file written.
  await writeManifest(dir, await buildManifest({
    dataDir: dir, written: Object.keys(files), scanStartedAt: started, generatedAt: started,
    registry: { readAt: started, attemptedAt: started, attemptOk: true }, previous: { verified: true },
    environment: { GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_REPOSITORY: "Stackduke/mcp-scanner" },
  }));
}

/**
 * A trouble the fake store makes for one request: answer `status` instead of handling it, or, with `landed`,
 * handle a PUT (store the object) and then answer `status` as if it had failed.
 */
interface Fault { status: number; headers?: Record<string, string>; landed?: boolean }

/** A local stand-in for R2's S3 API: checks each request's signature, and keeps objects in memory. */
async function fakeS3(options: { failPut?: string; beforePointerPut?: () => Promise<void>; locked?: boolean; bucket?: string; dropMetadata?: boolean; ignoreIfMatch?: boolean; weakEtag?: "when-compressed" | "always"; fault?: (method: string, key: string) => Fault | undefined } = {}) {
  const bucket = options.bucket ?? "radar";
  const objects = new Map<string, { body: Buffer; headers: Record<string, string> }>();
  let pointerPuts = 0;
  const requests: Array<{ method: string; key: string; acceptEncoding?: string; signedHeaders?: string; ifMatch?: string; amzDate?: string }> = [];
  const credentials = { accessKeyId: "test-key-id", secretAccessKey: "test-secret" };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      const key = decodeURIComponent(url.pathname.slice(`/${bucket}/`.length));
      // The signature is recomputed from what arrived: a header changed on the way, or the wrong body, fails it.
      const auth = /SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(String(request.headers.authorization));
      requests.push({ method: request.method ?? "", key, acceptEncoding: request.headers["accept-encoding"], signedHeaders: auth?.[1], ifMatch: request.headers["if-match"], amzDate: String(request.headers["x-amz-date"]) });
      const names = (auth?.[1] ?? "").split(";").filter((name) => !["host", "x-amz-date", "x-amz-content-sha256"].includes(name));
      const amzDate = String(request.headers["x-amz-date"]);
      const date = new Date(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`);
      const expected = signV4({ method: request.method ?? "", url, headers: Object.fromEntries(names.map((name) => [name, String(request.headers[name])])), payloadHash: sha(body), credentials, region: "auto", service: "s3", date });
      if (!url.pathname.startsWith(`/${bucket}/`) || request.headers["x-amz-content-sha256"] !== sha(body) || expected.authorization !== request.headers.authorization) { response.writeHead(403).end("SignatureDoesNotMatch"); return; }
      // Another run's turn, between this run's last read of latest.json and its write (the first time only).
      if (request.method === "PUT" && key === "latest.json" && (pointerPuts += 1) === 1) await options.beforePointerPut?.();
      const fault = options.fault?.(request.method ?? "", key);
      if (fault && !fault.landed) { response.writeHead(fault.status, fault.headers).end("<Error><Code>SlowDown</Code></Error>"); return; }
      const stored = objects.get(key);
      if (request.method === "HEAD" || request.method === "GET") {
        if (!stored) { response.writeHead(404).end(); return; }
        // As Cloudflare does in front of R2: a GET that accepts gzip gets the body compressed and its ETag made weak.
        const gzip = request.method === "GET" && options.weakEtag !== undefined && /\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""));
        const weak = gzip || (request.method === "GET" && options.weakEtag === "always");
        const sent = gzip ? gzipSync(stored.body) : stored.body;
        response.writeHead(200, { ...stored.headers, ...(weak ? { etag: `W/${stored.headers.etag}` } : {}), ...(gzip ? { "content-encoding": "gzip" } : {}), "content-length": String(sent.length) }).end(request.method === "GET" ? sent : undefined);
        return;
      }
      if (request.method === "PUT") {
        if (options.failPut === key) { response.writeHead(500).end("InternalError"); return; }
        // As R2 does under a bucket lock on every prefix but latest.json: the lock is checked before any condition.
        if (options.locked && stored && key !== "latest.json") { response.writeHead(409).end("<Error><Code>ObjectLockedByBucketPolicy</Code></Error>"); return; }
        // As R2 does: If-None-Match: * only if absent, If-Match only if the ETag is the one there now.
        if (request.headers["if-none-match"] === "*" && stored) { response.writeHead(412).end("PreconditionFailed"); return; }
        if (!options.ignoreIfMatch && request.headers["if-match"] !== undefined && request.headers["if-match"] !== stored?.headers.etag) { response.writeHead(412).end("PreconditionFailed"); return; }
        const headers: Record<string, string> = { etag: `"${createHash("md5").update(body).digest("hex")}"` };
        for (const name of ["content-type", "cache-control", ...(options.dropMetadata ? [] : ["x-amz-meta-source-sha256"])]) if (request.headers[name]) headers[name] = String(request.headers[name]);
        objects.set(key, { body, headers });
        response.writeHead(fault?.status ?? 200).end();
        return;
      }
      response.writeHead(405).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Retries wait for nothing here; the waits and the log lines are kept for the tests to look at.
  const waits: number[] = [], logs: string[] = [];
  const retry = { sleep: async (ms: number) => { waits.push(ms); }, random: () => 0.5, log: (line: string) => logs.push(line) };
  return { objects, requests, endpoint, credentials, waits, logs, retry, store: s3Store({ endpoint, bucket, credentials, retry }) };
}

test("SigV4 signs as AWS's published examples do", () => {
  const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
  const date = new Date("2013-05-24T00:00:00Z");
  const get = signV4({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), headers: { range: "bytes=0-9" }, payloadHash: sha(""), credentials, region: "us-east-1", service: "s3", date });
  assert.match(get.authorization as string, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  const put = signV4({ method: "PUT", url: new URL(`https://examplebucket.s3.amazonaws.com/${encodeKey("test$file.text")}`), headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" }, payloadHash: sha("Welcome to Amazon S3."), credentials, region: "us-east-1", service: "s3", date });
  assert.match(put.authorization as string, /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
});

test("keys follow the layout: scan ids from the start time, content-addressed lists, nothing else", () => {
  assert.equal(scanIdOf(started), scanId);
  assert.equal(scanIdOf("2026-10-18T13:35:49+02:00"), "2026-10-18T113549Z");
  assert.throws(() => scanIdOf("yesterday"));
  assert.equal(listKey(idA, "f".repeat(64)), `lists/${idA}/${"f".repeat(64)}.json`);
  for (const key of ["latest.json", `scans/${scanId}/scan.json`, `scans/${scanId}/manifest.sigstore.json`, `snapshots/${scanId}/endpoints.jsonl.gz`, `lists/${idA}/${"0".repeat(64)}.json`, `evidence/${idA}/${"0".repeat(64)}.json`]) assert.ok(isLayoutKey(key), key);
  for (const key of ["latest.json.bak", `scans/${scanId}/other.json`, `scans/${scanId}/feed.json`, `snapshots/${scanId}/scan.json`, "scans/2026-11-25/scan.json", `lists/signed-in-stripe/${"0".repeat(64)}.json`, `lists/${idA}/../latest.json`, "watched/stripe.json"]) assert.ok(!isLayoutKey(key), key);
});

test("a scan folder becomes exactly the layout's objects, with the right types and cache headers", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  const listBytes = await readFile(path.join(dir, listA));
  assert.deepEqual(plan.objects.map((object) => object.key).sort(), [
    listKey(idA, sha(listBytes)),
    ...["manifest.json", "scan.json"].map((name) => `scans/${scanId}/${name}`),
    ...["endpoints.jsonl.gz", "feed.json", "hosts.json", "lists.jsonl.gz", "lookup.json", "registry.json", "servers.json"].map((name) => `snapshots/${scanId}/${name}`),
  ].sort());
  for (const object of plan.objects) {
    assert.equal(object.contentType, object.key.endsWith(".gz") ? "application/gzip" : "application/json", object.key);
    assert.equal(object.cacheControl, "public, max-age=31536000, immutable", object.key);
  }
  const bundle = plan.objects.find((object) => object.key.endsWith("lists.jsonl.gz"));
  const line = JSON.parse(gunzipSync(bundle?.body as Buffer).toString("utf8").trim());
  assert.deepEqual(line, { id: idA, path: listA, sha256: sha(listBytes), list: JSON.parse(listBytes.toString("utf8")) });
  assert.equal(plan.record.source.kind, "track");
  assert.deepEqual(plan.record.lists, { current: 1, written: [listKey(idA, sha(listBytes))] });
  assert.equal(plan.record.signed, false);
  // A list the scan did not rewrite is in the bundle, but gets no object of its own: an earlier scan wrote it.
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  manifest.files = manifest.files.filter((file: { path: string }) => file.path !== listA);
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  const again = planScan(await scanInputFromFolder(dir));
  assert.equal(again.objects.filter((object) => object.key.startsWith("lists/")).length, 0);
  assert.equal(again.record.lists.current, 1);
});

test("the folder must be the one its manifest describes, and a required signature must verify", async () => {
  const dir = await folder();
  await writeScan(dir);
  await writeFile(path.join(dir, "feed.json"), "{}\n");
  await assert.rejects(scanInputFromFolder(dir), /feed\.json: does not match its sha256/);
  // A list the scan did not write is covered too, by the digest of the whole folder.
  const unwritten = await folder();
  await writeScan(unwritten);
  await mkdir(path.join(unwritten, "lists", "00"), { recursive: true });
  await writeFile(path.join(unwritten, "lists", "00", `other-${"0".repeat(12)}.json`), "{}\n");
  await assert.rejects(scanInputFromFolder(unwritten), /does not match the manifest's digest/);
  const other = await folder();
  await writeScan(other, { manifestExtra: { "notes.json": "{}\n" } });
  await assert.rejects(scanInputFromFolder(other), /notes\.json has no place in the layout/);
  await rm(path.join(other, "manifest.json"));
  await assert.rejects(scanInputFromFolder(other), /no manifest\.json/);

  // The scanner's .gitattributes is in the folder and the manifest, and is not published.
  const attributes = await folder();
  await writeScan(attributes, { manifestExtra: { ".gitattributes": "* text eol=lf\n" } });
  assert.ok(planScan(await scanInputFromFolder(attributes)).objects.every((object) => !object.key.includes("gitattributes")));

  const signed = await folder();
  await writeScan(signed);
  await assert.rejects(scanInputFromFolder(signed, { requireSignature: true }), /no manifest\.sigstore\.json/);
  await writeFile(path.join(signed, "manifest.sigstore.json"), "{\"bundle\":true}\n");
  const asked: string[][] = [];
  const input = await scanInputFromFolder(signed, { requireSignature: true, cosign: async (args) => { asked.push(args); return { code: 0, output: "Verified OK" }; } });
  assert.ok(asked[0]?.includes("--certificate-identity"));
  const plan = planScan(input);
  assert.equal(plan.record.signed, true);
  assert.ok(plan.objects.some((object) => object.key === `scans/${scanId}/manifest.sigstore.json`));
  await assert.rejects(scanInputFromFolder(signed, { requireSignature: true, cosign: async () => ({ code: 1, output: "error: invalid signature" }) }), /signature did not verify/);
});

test("publishing writes every object, then latest.json last, with metadata a re-run can compare", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  const s3 = await fakeS3();
  const report = await publish(plan, s3.store, { now: () => new Date("2026-11-25T15:00:00Z") });
  assert.equal(report.written, plan.objects.length);
  const puts = s3.requests.filter((request) => request.method === "PUT");
  assert.equal(puts.length, plan.objects.length + 1);
  assert.equal(puts.at(-1)?.key, "latest.json");
  const pointer = JSON.parse(s3.objects.get("latest.json")?.body.toString("utf8") as string);
  assert.deepEqual(pointer, { layout: 1, scan: scanId, record: `scans/${scanId}/scan.json`, scans: [scanId], withdrawn: [], updatedAt: "2026-11-25T15:00:00.000Z" });
  assert.equal(s3.objects.get("latest.json")?.headers["cache-control"], "public, max-age=60");
  const endpoints = s3.objects.get(`snapshots/${scanId}/endpoints.jsonl.gz`);
  assert.equal(gunzipSync(endpoints?.body as Buffer).toString("utf8"), await readFile(path.join(dir, "endpoints.jsonl"), "utf8"));
  assert.equal(endpoints?.headers["content-type"], "application/gzip");
  assert.equal(endpoints?.headers["x-amz-meta-source-sha256"], sha(await readFile(path.join(dir, "endpoints.jsonl"))));

  // The same scan again: nothing is rewritten, and the pointer stays on it.
  s3.requests.length = 0;
  const rerun = await publish(planScan(await scanInputFromFolder(dir)), s3.store);
  assert.deepEqual([rerun.written, rerun.present], [0, plan.objects.length]);
  assert.deepEqual(s3.requests.filter((request) => request.method === "PUT").map((request) => request.key), ["latest.json"]);
});

test("an immutable key already there with other content is never overwritten, and the pointer does not move", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  const s3 = await fakeS3();
  const feedKey = `snapshots/${scanId}/feed.json`;
  s3.objects.set(feedKey, { body: Buffer.from("{\"other\":true}\n"), headers: { "x-amz-meta-source-sha256": sha("{\"other\":true}\n") } });
  await assert.rejects(publish(plan, s3.store, { concurrency: 1 }), new RegExp(`${feedKey} is already in the bucket with different content`));
  assert.equal(s3.objects.get(feedKey)?.body.toString("utf8"), "{\"other\":true}\n");
  assert.ok(!s3.objects.has("latest.json"));
  assert.ok(!s3.requests.some((request) => request.method === "PUT" && request.key === feedKey));
  // An object with no recorded hash is not taken on trust either.
  const bare = await fakeS3();
  bare.objects.set(feedKey, { body: Buffer.from("{}"), headers: {} });
  await assert.rejects(publish(plan, bare.store), /already in the bucket with different content/);
});

test("a key written by someone else between the look and the write is compared, not overwritten", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  const looks = new Map<string, number>();
  const racing = (sameContent: boolean): Store => ({
    async head(key) { const seen = (looks.get(key) ?? 0) + 1; looks.set(key, seen); return seen === 1 ? null : sameContent ? (plan.objects.find((object) => object.key === key)?.sourceSha256 ?? "") : "0".repeat(64); },
    async putNew() { return false; },
    async getPointer() { return null; },
    async putPointer() { throw new Error("pointer written"); },
  });
  await assert.rejects(publish(plan, racing(true)), /pointer written/);
  looks.clear();
  await assert.rejects(publish(plan, racing(false)), /different content/);
});

test("under a bucket lock, a key someone else wrote first is compared, not a failure", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  const s3 = await fakeS3({ locked: true });
  await publish(plan, s3.store);
  // The first HEAD of each key says absent, as if the key were written between the look and the write: each PUT meets the lock.
  const blind = (): Store => {
    const seen = new Set<string>();
    return { ...s3.store, head: async (key) => { if (seen.has(key)) return s3.store.head(key); seen.add(key); return null; } };
  };
  const report = await publish(plan, blind());
  assert.deepEqual([report.written, report.present], [0, plan.objects.length]);
  // Other content under the lock still stops the run.
  const feedKey = `snapshots/${scanId}/feed.json`;
  s3.objects.set(feedKey, { body: Buffer.from("{}"), headers: { "x-amz-meta-source-sha256": sha("{}") } });
  await assert.rejects(publish(plan, blind()), /already in the bucket with different content/);
});

test("when any object fails to upload, latest.json is not written", async () => {
  const dir = await folder();
  await writeScan(dir);
  const s3 = await fakeS3({ failPut: `snapshots/${scanId}/servers.json` });
  await assert.rejects(publish(planScan(await scanInputFromFolder(dir)), s3.store), /PUT snapshots\/.*servers\.json answered 500/);
  assert.ok(!s3.requests.some((request) => request.key === "latest.json" && request.method === "PUT"));
});

test("the pointer never moves back to an older scan, and lists every scan", async () => {
  const newer = { layout: 1, scan: "2026-11-26T040000Z", record: "scans/2026-11-26T040000Z/scan.json", scans: ["2026-11-26T040000Z"], withdrawn: [], updatedAt: "x" };
  const pointer = nextPointer(newer, scanId, "now");
  assert.equal(pointer.scan, "2026-11-26T040000Z");
  assert.deepEqual(pointer.scans, ["2026-11-26T040000Z", scanId]);
  const dir = await folder();
  await writeScan(dir);
  const s3 = await fakeS3();
  s3.objects.set("latest.json", { body: Buffer.from("not json"), headers: { etag: "\"0\"" } });
  await assert.rejects(publish(planScan(await scanInputFromFolder(dir)), s3.store), /latest\.json in the bucket is not valid JSON/);
  assert.deepEqual(s3.requests.map((request) => request.method), ["GET"]);
});

test("--dry-run prints the plan and makes no network call, even with a bucket's keys set", async () => {
  const dir = await folder();
  await writeScan(dir);
  let calls = 0;
  const lines: string[] = [];
  const code = await radarMain(["publish", `--data=${dir}`, "--dry-run"], {
    env: { R2_ACCOUNT_ID: "0".repeat(32), R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "secret" },
    fetchImpl: (async () => { calls += 1; throw new Error("no network in a dry run"); }) as unknown as typeof fetch,
    log: (line) => lines.push(line),
    now: soon,
  });
  assert.equal(code, 0);
  assert.equal(calls, 0);
  assert.match(lines.join("\n"), new RegExp(`snapshots/${scanId}/endpoints\\.jsonl\\.gz`));
  assert.match(lines.join("\n"), /latest\.json {2}last/);
  // A target must be named, and only one.
  assert.equal(await radarMain(["publish", `--data=${dir}`], { log: () => undefined }), 2);
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--dry-run", `--to-folder=${dir}`], { log: () => undefined }), 2);
});

test("the CLI uploads to a bucket with the keys from the environment", async () => {
  const dir = await folder();
  await writeScan(dir);
  const s3 = await fakeS3({ bucket: "radar-preflight" });
  const code = await radarMain(["publish", `--data=${dir}`, "--bucket=radar-preflight", "--unsigned", `--endpoint=${s3.endpoint}`], { env: { R2_ACCESS_KEY_ID: "test-key-id", R2_SECRET_ACCESS_KEY: "test-secret" }, log: () => undefined, now: soon });
  assert.equal(code, 0);
  assert.ok(s3.objects.has(`scans/${scanId}/scan.json`));
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar-preflight", "--unsigned"], { env: {}, log: () => undefined }), 2);
  // The stand-in checks signatures for real: a wrong secret is turned away.
  await assert.rejects(radarMain(["publish", `--data=${dir}`, "--bucket=radar-preflight", "--unsigned", `--endpoint=${s3.endpoint}`], { env: { R2_ACCESS_KEY_ID: "test-key-id", R2_SECRET_ACCESS_KEY: "wrong" }, log: () => undefined, now: soon }), /answered 403/);
  // A scan dated in the future (or long ago) is refused before anything is sent: the pointer never moves back, so it would stick.
  const before = s3.requests.length;
  for (const clock of ["2026-11-20T00:00:00Z", "2026-12-10T00:00:00Z"]) {
    assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar-preflight", "--unsigned", `--endpoint=${s3.endpoint}`], { env: { R2_ACCESS_KEY_ID: "test-key-id", R2_SECRET_ACCESS_KEY: "test-secret" }, log: () => undefined, now: () => new Date(clock) }), 1, clock);
  }
  assert.equal(s3.requests.length, before);
});

test("a local folder store keeps the same rules", async () => {
  const dir = await folder();
  await writeScan(dir);
  const out = await folder();
  const plan = planScan(await scanInputFromFolder(dir));
  assert.equal((await publish(plan, folderStore(out))).written, plan.objects.length);
  assert.equal((await publish(plan, folderStore(out))).present, plan.objects.length);
  await writeFile(path.join(out, "snapshots", scanId, "lookup.json"), "{}\n");
  await assert.rejects(publish(plan, folderStore(out)), /lookup\.json is already in the bucket with different content/);
});

test("nothing about a server tracked privately is ever planned", async () => {
  // Layout 1 has no place for any server watched with a sign-in, whatever the catalog says.
  assert.ok(Object.keys(signedInServers).length > 0);
  const privateEndpoint = { id: "signed-in-github", url: "https://api.githubcopilot.com/mcp/", names: [], signedIn: "github", firstSeen: started, inRegistry: false, checks: [], changes: [], file: "lists/si/api.githubcopilot.com-signed-in-github.json" };
  const cases: Array<[string, ScanOptions]> = [
    ["an endpoint record", { extraEndpoints: [privateEndpoint] }],
    ["an endpoint record with only the signedIn field", { extraEndpoints: [{ ...privateEndpoint, id: "000000000000" }] }],
    ["a feed entry", { feed: { version: 1, watched: [{ id: "signed-in-stripe", vendor: "stripe" }], changes: [] } }],
    ["a feed change", { feed: { version: 1, watched: [], changes: [{ id: "signed-in-linear" }] } }],
    ["a servers row", { servers: [{ id: "signed-in-supabase" }] }],
    ["a list file", { manifestExtra: { "lists/si/mcp.stripe.com-signed-in-stripe.json": "{}\n" } }],
    ["a watched file", { manifestExtra: { "watched/linear.json": "{}\n" } }],
    // Sites whose terms forbid publishing about them (catalog `forbidden`, the tracker's keptOffSites).
    ["an endpoint on a kept-off site", { extraEndpoints: [{ id: endpointId("https://mcp.sentry.dev/mcp"), url: "https://mcp.sentry.dev/mcp", names: [], firstSeen: started, inRegistry: true, checks: [], changes: [] }] }],
    ["a list named for a kept-off host", { manifestExtra: { "lists/ab/mcp.sentry.dev-abcdefabcdef.json": `${JSON.stringify({ source: "https://elsewhere.example.com/mcp", tools: [] })}\n` } }],
    ["a list read from a kept-off address", { manifestExtra: { "lists/ab/other.example.com-abcdefabcdef.json": `${JSON.stringify({ source: "https://mcp.airtable.com/mcp", tools: [] })}\n` } }],
    ["a feed change on a kept-off site", { feed: { version: 1, watched: [], changes: [{ id: "abcdefabcdef", url: "https://eu.sentry.io/mcp" }] } }],
    ["a kept-off host in hosts.json", { manifestExtra: { "hosts.json": `${JSON.stringify({ version: 1, hosts: { "api.intercom.com": { overBudgetRuns: 1 } } })}\n` } }],
    // The same with a trailing dot, which DNS reads as the same host, and on a vendor's other domain.
    ["an endpoint on a kept-off site, with a trailing dot", { extraEndpoints: [{ id: endpointId("https://mcp.sentry.dev./mcp"), url: "https://mcp.sentry.dev./mcp", names: [], firstSeen: started, inRegistry: true, checks: [], changes: [] }] }],
    ["an endpoint on a kept-off vendor's other domain", { extraEndpoints: [{ id: endpointId("https://api.intercom.io/mcp"), url: "https://api.intercom.io/mcp", names: [], firstSeen: started, inRegistry: true, checks: [], changes: [] }] }],
    ["a feed entry on a kept-off site, with a trailing dot", { feed: { version: 1, watched: [], changes: [{ id: "abcdefabcdef", url: "https://eu.sentry.io./mcp" }] } }],
    ["a kept-off host in hosts.json, with a trailing dot", { manifestExtra: { "hosts.json": `${JSON.stringify({ version: 1, hosts: { "mcp.sentry.dev.": { overBudgetRuns: 1 } } })}\n` } }],
    ["a list named for a kept-off host, with a trailing dot", { manifestExtra: { "lists/ab/mcp.sentry.dev.-abcdefabcdef.json": `${JSON.stringify({ source: "https://elsewhere.example.com/mcp", tools: [] })}\n` } }],
    ["a list read from a kept-off address, with a trailing dot", { manifestExtra: { "lists/ab/other.example.com-abcdefabcdef.json": `${JSON.stringify({ source: "https://MCP.AIRTABLE.COM.:443/mcp", tools: [] })}\n` } }],
  ];
  for (const [what, options] of cases) {
    const dir = await folder();
    await writeScan(dir, options);
    const error = await (async () => { try { planScan(await scanInputFromFolder(dir)); } catch (caught) { return caught; } return null; })();
    assert.ok(error instanceof PrivateDataError, `${what} was not refused`);
    // The refusal names no vendor: the log it lands in is public.
    assert.doesNotMatch((error as Error).message, /github|stripe|linear|supabase|sentry|airtable|intercom/i, what);
  }
  // Only the scanner's own fields decide: a public server naming a tool after a vendor is published as usual.
  const dir = await folder();
  await writeScan(dir, { listText: `${JSON.stringify({ source: urlA, takenAt: started, tools: [{ name: "signed-in-github", kind: "read" }] })}\n` });
  assert.ok(planScan(await scanInputFromFolder(dir)).objects.length > 0);
  // Even a vendor the catalog marked publish: true is refused: the layout has no place for it yet.
  assert.equal(isPrivateRecord({ id: "signed-in-github", signedIn: "github" }), true);
  assert.equal(isPrivateRecord({ id: idA }), false);
});

test("a list is published only when restore can rebuild it byte for byte: one line of JSON and a newline", async () => {
  const json = JSON.stringify({ source: urlA, takenAt: started, tools: [] });
  for (const [what, listText] of [["no newline at the end", json], ["Windows line endings", `${json}\r\n`], ["space in front", ` ${json}\n`], ["two newlines", `${json}\n\n`]]) {
    const dir = await folder();
    await writeScan(dir, { listText });
    await assert.rejects(async () => planScan(await scanInputFromFolder(dir)), /restore could not rebuild/, what);
  }
  // A byte-order mark is refused before that: the list does not parse, so its address cannot be read.
  const marked = await folder();
  await writeScan(marked, { listText: `\ufeff${json}\n` });
  await assert.rejects(async () => planScan(await scanInputFromFolder(marked)), /cannot be read/);
  const dir = await folder();
  await writeScan(dir, { listText: `${json}\n` });
  assert.ok(planScan(await scanInputFromFolder(dir)).objects.length > 0);
});

test("an address that cannot be read is refused, not taken as off the kept-off sites", async () => {
  const endpoint = (url: unknown) => ({ id: "abcdefabcdef", ...(url === undefined ? {} : { url }), names: [], firstSeen: started, inRegistry: true, checks: [], changes: [] });
  const cases: Array<[string, ScanOptions]> = [
    ["an endpoint whose address is not a URL", { extraEndpoints: [endpoint("not an address")] }],
    ["an endpoint with no address", { extraEndpoints: [endpoint(undefined)] }],
    ["an endpoint whose address has no host", { extraEndpoints: [endpoint("mailto:someone")] }],
    ["a feed change whose address is not a URL", { feed: { version: 1, watched: [], changes: [{ id: "abcdefabcdef", url: "https://" }] } }],
    ["a feed entry with no address", { feed: { version: 1, watched: [{ id: idA, vendor: "example" }], changes: [] } }],
    ["a hosts.json key that is not a host", { manifestExtra: { "hosts.json": `${JSON.stringify({ version: 1, hosts: { "mcp.sentry.dev/@a.example.com": { overBudgetRuns: 1 } } })}\n` } }],
    ["a list whose source is not a URL", { manifestExtra: { "lists/ab/other.example.com-abcdefabcdef.json": `${JSON.stringify({ source: "nowhere", tools: [] })}\n` } }],
    ["a list with no source", { manifestExtra: { "lists/ab/other.example.com-abcdefabcdef.json": `${JSON.stringify({ tools: [] })}\n` } }],
  ];
  for (const [what, options] of cases) {
    const dir = await folder();
    await writeScan(dir, options);
    const error = await (async () => { try { planScan(await scanInputFromFolder(dir)); } catch (caught) { return caught; } return null; })();
    assert.ok(error instanceof PrivateDataError, `${what} was not refused`);
    assert.match((error as Error).message, /cannot be read/, what);
  }
  assert.equal(siteVerdict("https://a.example.com/mcp"), "public");
  assert.equal(siteVerdict("https://mcp.sentry.dev/mcp"), "kept off");
  for (const url of [undefined, null, 42, "", "nowhere", "mailto:someone"]) assert.equal(siteVerdict(url), "unreadable", String(url));
  // The tracker cuts a long host short in a list's name; the list's own address (source) is what is judged.
  const longHost = `${"a".repeat(60)}.example.com`;
  const cut = `lists/ab/${"a".repeat(60)}…-abcdefabcdef.json`;
  assert.equal(listVerdict(cut, JSON.stringify({ source: `https://${longHost}/mcp` })), "public");
  assert.equal(listVerdict(cut, JSON.stringify({ source: "https://mcp.sentry.dev/mcp" })), "kept off");
  assert.equal(listVerdict(cut, "{}"), "unreadable");
  assert.equal(listVerdict("lists/ab/mcp.sentry.dev-abcdefabcdef.json", JSON.stringify({ source: urlA })), "kept off");
});

test("two publishes that overlap both end up in latest.json, and it never moves back", async () => {
  const dir = await folder();
  await writeScan(dir);
  const older = planScan(await scanInputFromFolder(dir));
  const newerId = "2026-11-26T041700Z";
  const newer = planScan({ ...(await scanInputFromFolder(dir)), id: newerId });
  // While the older scan's run is about to write latest.json, a run for a newer scan does all of its work.
  let s3: Awaited<ReturnType<typeof fakeS3>> | undefined;
  s3 = await fakeS3({ beforePointerPut: async () => { await publish(newer, s3?.store as Store, { now: () => new Date("2026-11-26T05:00:00Z") }); } });
  const report = await publish(older, s3.store, { now: () => new Date("2026-11-26T05:01:00Z") });
  const pointer = JSON.parse(s3.objects.get("latest.json")?.body.toString("utf8") as string);
  assert.equal(pointer.scan, newerId, "the newer scan stays current");
  assert.deepEqual(pointer.scans, [newerId, scanId], "neither scan is lost");
  assert.deepEqual(report.pointer.scans, [newerId, scanId]);
  // The losing write was refused by the store, then the run read latest.json again and wrote it on that.
  const pointerRequests = s3.requests.filter((request) => request.key === "latest.json").map((request) => request.method);
  assert.deepEqual(pointerRequests, ["GET", "GET", "PUT", "GET", "GET", "PUT", "GET", "PUT"]);
});

test("latest.json is left alone when it keeps changing under the run", async () => {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  let writes = 0;
  const busy: Store = {
    async head() { return null; },
    async putNew() { return true; },
    async getPointer() { return null; },
    async putPointer() { writes += 1; return false; },
  };
  await assert.rejects(publish(plan, busy), /latest\.json changed under this run 5 times/);
  assert.equal(writes, 5);
});

test("each top file may hold only the fields the layout knows, about endpoints of the scan", async () => {
  const cases: Array<[string, ScanOptions, RegExp]> = [
    ["a new feed field", { feed: { version: 1, watched: [], changes: [], privateTotals: {} } }, /feed\.json has fields layout 1 does not know \(privateTotals\)/],
    ["a servers row of no endpoint", { servers: [{ id: idA }, { id: "0123456789ab", url: "https://elsewhere.example.com" }] }, /servers\.json row 2 is not an endpoint of this scan/],
    ["a lookup row of no endpoint", { manifestExtra: { "lookup.json": `${JSON.stringify({ version: 1, rows: [["x", "https://elsewhere.example.com/mcp", 1]] })}\n` } }, /lookup\.json is not the lookup of this scan's servers\.json/],
    // The address of an endpoint of the scan, but not a row of its servers table: what a private record's row would look like.
    ["a lookup row the servers table does not have", { manifestExtra: { "lookup.json": `${JSON.stringify({ version: 1, generatedAt: started, rows: [...lookupOf([serverRow(idA, urlA)]), ["", "https://b.example.com/mcp", 9, "2026-11-25", 0, { write: 9 }]] })}\n` } }, /lookup\.json is not the lookup of this scan's servers\.json/],
    ["a new registry field", { manifestExtra: { "registry.json": `${JSON.stringify({ readAt: started, token: "x" })}\n` } }, /registry\.json has fields layout 1 does not know \(token\)/],
    ["a hosts entry with more than its counters", { manifestExtra: { "hosts.json": `${JSON.stringify({ version: 1, hosts: { "a.example.com": { overBudgetRuns: 1, tools: [] } } })}\n` } }, /hosts\.json has fields layout 1 does not know/],
  ];
  for (const [what, options, expected] of cases) {
    const dir = await folder();
    await writeScan(dir, options);
    const input = await scanInputFromFolder(dir);
    assert.throws(() => planScan(input), expected, what);
  }
});

test("a list no endpoint names is kept under the id in its file name; one with no id is left out", async () => {
  const orphanId = "cccccccccccc";
  const orphan = `lists/cc/gone.example.com-${orphanId}.json`;
  const orphanText = `${JSON.stringify({ source: "https://gone.example.com/mcp", tools: [] })}\n`;
  const dir = await folder();
  await writeScan(dir, { manifestExtra: { [orphan]: orphanText } });
  // Not written by this scan: an older scan wrote it, so it is in the folder and its digest.
  await writeFile(path.join(dir, "lists", "cc", "notes.json"), "{}\n");
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  await rm(path.join(dir, "manifest.json"));
  await writeManifest(dir, await buildManifest({
    dataDir: dir, written: manifest.files.map((file: { path: string }) => file.path), scanStartedAt: started, generatedAt: started,
    registry: { readAt: started, attemptedAt: started, attemptOk: true }, previous: { verified: true }, environment: {},
  }));
  const plan = planScan(await scanInputFromFolder(dir));
  assert.deepEqual([plan.orphanLists, plan.leftOutLists], [1, 1]);
  assert.ok(plan.objects.some((object) => object.key === listKey(orphanId, sha(orphanText))));
  const lines = gunzipSync(plan.objects.find((object) => object.key.endsWith("lists.jsonl.gz"))?.body as Buffer).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.id, line.path]).sort(), [[idA, listA], [orphanId, orphan]].sort());
});

test("evidence is kept only for an endpoint of the scan", async () => {
  const dir = await folder();
  await writeScan(dir);
  const input = await scanInputFromFolder(dir);
  const response = Buffer.from("{\"status\":401}\n");
  const plan = planScan({ ...input, evidence: new Map([[`evidence/${idA}/first.json`, response]]) });
  assert.deepEqual(plan.record.evidence, [evidenceKey(idA, sha(response))]);
  assert.ok(plan.objects.some((object) => object.key === evidenceKey(idA, sha(response))));
  for (const evidencePath of [`evidence/${"0".repeat(12)}/first.json`, "evidence/signed-in-stripe/first.json", `evidence/${idA}/../first.json`]) {
    assert.throws(() => planScan({ ...input, evidence: new Map([[evidencePath, response]]) }), /is not evidence for an endpoint of this scan/, evidencePath);
  }
});

test("a top file put in the folder after its manifest was written is refused", async () => {
  const dir = await folder();
  await writeScan(dir, { manifestExtra: {} });
  await rm(path.join(dir, "hosts.json"));
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  await rm(path.join(dir, "manifest.json"));
  await writeManifest(dir, await buildManifest({
    dataDir: dir, written: manifest.files.map((file: { path: string }) => file.path).filter((name: string) => name !== "hosts.json"), scanStartedAt: started, generatedAt: started,
    registry: { readAt: started, attemptedAt: started, attemptOk: true }, previous: { verified: true }, environment: {},
  }));
  assert.ok(planScan(await scanInputFromFolder(dir)).objects.every((object) => !object.key.endsWith("hosts.json")));
  await writeFile(path.join(dir, "hosts.json"), `${JSON.stringify({ version: 1, hosts: {} })}\n`);
  await assert.rejects(scanInputFromFolder(dir), /does not match the manifest's digest/);
});

test("an error from the store reaches the log without the secret key", async () => {
  const credentials = { accessKeyId: "test-key-id", secretAccessKey: "s3cr3t-value-never-logged" };
  // A store that answers with everything it was sent, headers included.
  const echo = (async (input: URL | string, init?: RequestInit) => new Response(`${String(input)} ${JSON.stringify(init?.headers)}`, { status: 500 })) as typeof fetch;
  const store = s3Store({ endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "radar", credentials, fetchImpl: echo, retry: { sleep: async () => undefined, log: () => undefined } });
  const error = await store.getPointer().then(() => null, (caught: unknown) => caught as Error);
  assert.match(error?.message ?? "", /GET latest\.json answered 500/);
  assert.doesNotMatch(error?.message ?? "", /s3cr3t/);
});

test("a withdrawn scan stays withdrawn: it is never current or listed again, and uploads keep the list", async () => {
  const good = "2026-11-24T041700Z", bad = scanId, later = "2026-11-26T041700Z";
  // As an admin leaves latest.json after taking back a bad scan.
  const rolledBack = { layout: 1, scan: good, record: `scans/${good}/scan.json`, scans: [good], withdrawn: [bad], updatedAt: "x" };
  assert.throws(() => nextPointer(rolledBack, bad, "now"), /was withdrawn/);
  const older = nextPointer(rolledBack, "2026-11-20T041700Z", "now");
  assert.deepEqual([older.scan, older.scans, older.withdrawn], [good, [good, "2026-11-20T041700Z"], [bad]]);
  const next = nextPointer(older, later, "now");
  assert.deepEqual([next.scan, next.scans, next.withdrawn], [later, [later, good, "2026-11-20T041700Z"], [bad]]);
  // Even a bad id left in `scans` by mistake is not made current again.
  assert.equal(nextPointer({ ...rolledBack, scans: [bad, good] }, "2026-11-20T041700Z", "now").scan, good);

  // Re-running the bad scan's upload is refused before anything is sent.
  const dir = await folder();
  await writeScan(dir);
  const s3 = await fakeS3();
  s3.objects.set("latest.json", { body: Buffer.from(JSON.stringify(rolledBack)), headers: { etag: "\"1\"" } });
  await assert.rejects(publish(planScan(await scanInputFromFolder(dir)), s3.store), /was withdrawn from latest\.json/);
  assert.deepEqual(s3.requests.map((request) => request.method), ["GET"]);
  // A pointer from before withdrawn existed reads as none withdrawn.
  assert.deepEqual(nextPointer({ layout: 1, scan: good, record: "", scans: [good], updatedAt: "x" } as never, later, "now").withdrawn, []);
});

test("an upload to a bucket needs a verified signature, unless --unsigned says otherwise", async () => {
  const dir = await folder();
  await writeScan(dir);
  const s3 = await fakeS3();
  const env = { R2_ACCESS_KEY_ID: "test-key-id", R2_SECRET_ACCESS_KEY: "test-secret" };
  const lines: string[] = [];
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar", `--endpoint=${s3.endpoint}`], { env, log: (line) => lines.push(line), now: soon }), 2);
  assert.match(lines.join("\n"), /needs --require-signature/);
  assert.equal(s3.requests.length, 0);
  // --unsigned only with a bucket, and never with --require-signature.
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--dry-run", "--unsigned"], { log: () => undefined, now: soon }), 2);
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar", "--unsigned", "--require-signature", `--endpoint=${s3.endpoint}`], { env, log: () => undefined, now: soon }), 2);
  // --unsigned is for the scratch bucket only: the public bucket radar never takes an unsigned scan.
  lines.length = 0;
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar", "--unsigned", `--endpoint=${s3.endpoint}`], { env, log: (line) => lines.push(line), now: soon }), 2);
  assert.match(lines.join("\n"), /never takes an unsigned scan/);
  assert.equal(s3.requests.length, 0);
  // Signed and verified (cosign stubbed), it goes up.
  await writeFile(path.join(dir, "manifest.sigstore.json"), "{\"bundle\":true}\n");
  assert.equal(await radarMain(["publish", `--data=${dir}`, "--bucket=radar", "--require-signature", `--endpoint=${s3.endpoint}`], { env, log: () => undefined, now: soon, cosign: async () => ({ code: 0, output: "Verified OK" }) }), 0);
  assert.ok(s3.objects.has(`scans/${scanId}/manifest.sigstore.json`));
});

test("a file changed after the folder was checked is not uploaded", async () => {
  const dir = await folder();
  await writeScan(dir);
  await writeFile(path.join(dir, "manifest.sigstore.json"), "{\"bundle\":true}\n");
  // cosign runs after the hashes are checked: a write to the folder at that moment comes after the check.
  const cosign = async () => { await writeFile(path.join(dir, "feed.json"), "{\"version\":1,\"watched\":[],\"changes\":[]}\n"); return { code: 0, output: "Verified OK" }; };
  await assert.rejects(scanInputFromFolder(dir, { requireSignature: true, cosign }), /feed\.json changed after the folder was checked/);
});

test("the store's other answers are not taken for success", async () => {
  // A 409 that is not a bucket lock stops the run.
  const answer = (status: number, body: string, headers: Record<string, string> = {}) => s3Store({ endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "radar", credentials: { accessKeyId: "id", secretAccessKey: "secret" }, fetchImpl: (async () => new Response(body, { status, headers })) as unknown as typeof fetch });
  const dir = await folder();
  await writeScan(dir);
  const object = planScan(await scanInputFromFolder(dir)).objects[0] as Parameters<Store["putNew"]>[0];
  await assert.rejects(answer(409, "<Code>OperationAborted</Code>").putNew(object), /answered 409: <Code>OperationAborted/);
  assert.equal(await answer(409, "<Code>ObjectLockedByBucketPolicy</Code>").putNew(object), false);
  // latest.json without an ETag cannot be replaced safely.
  await assert.rejects(answer(200, "{}").getPointer(), /without an ETag/);
  assert.deepEqual(await answer(200, "{}", { etag: "\"e\"" }).getPointer(), { body: Buffer.from("{}"), etag: "\"e\"" });
});

test("latest.json is read uncompressed, so its ETag stays strong and it can be replaced", async () => {
  const s3 = await fakeS3({ weakEtag: "when-compressed" });
  const pointer = (scan: string) => ({ key: "latest.json", body: Buffer.from(`${scan}\n`), contentType: "application/json", cacheControl: "public, max-age=60", sourceSha256: "", sourceBytes: 0 });
  assert.equal(await s3.store.putPointer(pointer("a"), null), true);
  const current = await s3.store.getPointer();
  assert.deepEqual(current, { body: Buffer.from("a\n"), etag: s3.objects.get("latest.json")?.headers.etag });
  assert.match(current?.etag ?? "", /^"[^"]+"$/);
  const gets = s3.requests.filter((request) => request.method === "GET");
  assert.deepEqual(gets.map((request) => request.acceptEncoding), ["identity"]);
  // Sent but not signed: a proxy that rewrites Accept-Encoding cannot break the signature.
  assert.ok(gets.every((request) => request.signedHeaders && !request.signedHeaders.split(";").includes("accept-encoding")), String(gets[0]?.signedHeaders));
  assert.equal(await s3.store.putPointer(pointer("b"), current?.etag ?? null), true);
  assert.equal(s3.objects.get("latest.json")?.body.toString(), "b\n");
});

test("a weak ETag on latest.json is refused, not passed on to If-Match", async () => {
  const s3 = await fakeS3({ weakEtag: "always" });
  s3.objects.set("latest.json", { body: Buffer.from("{}\n"), headers: { etag: "\"0\"" } });
  await assert.rejects(s3.store.getPointer(), /answered a weak ETag \(W\/"0"\), so it cannot be replaced safely/);
});

test("a folder store replaces latest.json only if it is the version read", async () => {
  const out = await folder();
  const store = folderStore(out);
  const pointer = (scan: string) => ({ key: "latest.json", body: Buffer.from(`${scan}\n`), contentType: "application/json", cacheControl: "", sourceSha256: "", sourceBytes: 0 });
  assert.equal(await store.putPointer(pointer("a"), "stale"), false, "there is none, so no version matches");
  assert.equal(await store.putPointer(pointer("a"), null), true);
  assert.equal(await store.putPointer(pointer("b"), null), false, "there is one now");
  const current = await store.getPointer();
  assert.equal(await store.putPointer(pointer("b"), "0".repeat(64)), false);
  assert.equal(await store.putPointer(pointer("b"), current?.etag ?? null), true);
  assert.equal(await readFile(path.join(out, "latest.json"), "utf8"), "b\n");
});

/** The bucket as a reader sees it over HTTPS, served from a folder written by folderStore. */
const servedFrom = (root: string): typeof fetch => async (input) => {
  const url = new URL(String(input));
  const bytes = await readFile(path.join(root, ...decodeURIComponent(url.pathname).split("/").filter(Boolean))).catch(() => null);
  return bytes === null ? new Response(null, { status: 404 }) : new Response(new Uint8Array(bytes));
};
/** A scan published to a folder laid out as the bucket, from a scan folder with the tracker's .gitattributes. */
async function publishedScan(options: ScanOptions = {}): Promise<{ dir: string; bucket: string }> {
  const dir = await folder();
  await writeScan(dir, { ...options, manifestExtra: { ".gitattributes": dataAttributes, ...options.manifestExtra } });
  if (options.signature !== undefined) await writeFile(path.join(dir, "manifest.sigstore.json"), options.signature);
  const bucket = await folder();
  await publish(planScan(await scanInputFromFolder(dir)), folderStore(bucket));
  return { dir, bucket };
}

/** Changes one of a published scan's files, and its sha256 in scan.json to match, as someone who can write to the bucket would. */
async function rewrite(bucket: string, key: string, change: (text: string) => string): Promise<void> {
  const file = path.join(bucket, ...key.split("/")), gz = key.endsWith(".gz");
  const stored = await readFile(file);
  const text = change((gz ? gunzipSync(stored) : stored).toString("utf8"));
  await rm(file);
  await writeFile(file, gz ? gzipSync(text) : text);
  const recordFile = path.join(bucket, "scans", scanId, "scan.json");
  const record = JSON.parse(await readFile(recordFile, "utf8"));
  for (const entry of record.files) if (entry.key === key) Object.assign(entry, { sha256: sha(text), bytes: Buffer.byteLength(text) });
  await rm(recordFile);
  await writeFile(recordFile, JSON.stringify(record));
}

const rewriteBundle = (bucket: string, change: (text: string) => string) => rewrite(bucket, `snapshots/${scanId}/lists.jsonl.gz`, change);
const rewriteEndpoints = (bucket: string, change: (first: Record<string, unknown>) => void) => rewrite(bucket, `snapshots/${scanId}/endpoints.jsonl.gz`, (text) => {
  const [first, ...rest] = text.split("\n");
  const record = JSON.parse(first as string) as Record<string, unknown>;
  change(record);
  return [JSON.stringify(record), ...rest].join("\n");
});

test("restore rebuilds the scan's data folder from the bucket, byte for byte, with no key", async () => {
  // Odd spacing in a list: it must come back as it was written, not parsed and written out again.
  const listText = `{"source": "${urlA}",  "takenAt":"${started}","tools":[ {"name":"read_thing","kind":"read"} ]}\n`;
  const { dir, bucket } = await publishedScan({ listText });
  const to = path.join(await folder(), "tracker-data");
  const report = await restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket) });
  assert.deepEqual(report, { scan: scanId, files: 7, lists: 1, skipped: 0, matchesManifest: true, incomplete: false, verified: false });
  for (const relative of ["endpoints.jsonl", "feed.json", "servers.json", "lookup.json", "registry.json", "hosts.json", "manifest.json", ".gitattributes", listA]) {
    assert.deepEqual(await readFile(path.join(to, relative)), await readFile(path.join(dir, relative)), relative);
  }
  // The folder is exactly the scan's, so the next scan's check of where it starts passes.
  const check = await verifyManifest(to, { hashesOnly: true });
  assert.ok(check.ok, check.problems.join("; "));
  // The CLI says the same, and never writes into a folder that has files in it.
  const lines: string[] = [];
  assert.equal(await radarMain(["restore", "--from=https://data.example.com", `--to=${path.join(await folder(), "again")}`], { fetchImpl: servedFrom(bucket), log: (line) => lines.push(line) }), 0);
  assert.match(lines.join("\n"), /Restored scan 2026-11-25T142908Z: 7 files and 1 lists\.\nThe scan's files match the digest in its manifest\.\nIts signature was not checked/);
  await assert.rejects(restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket) }), /is not empty/);
  assert.equal(await radarMain(["restore", "--from=https://data.example.com"], { log: () => undefined }), 2);
  await assert.rejects(restore("http://data.example.com", path.join(await folder(), "x"), { fetchImpl: servedFrom(bucket) }), /https origin/);
});

test("restore skips a list on a site kept off since the scan was published", async () => {
  const { bucket } = await publishedScan();
  // A vendor marked forbidden after this scan went up: its list is in the published bundle.
  const sentryId = endpointId("https://mcp.sentry.dev/mcp");
  const sentryPath = `lists/${sentryId.slice(0, 2)}/mcp.sentry.dev-${sentryId}.json`;
  const sentryText = JSON.stringify({ source: "https://mcp.sentry.dev/mcp", takenAt: started, tools: [] });
  await rewriteBundle(bucket, (text) => `${text}{"id":"${sentryId}","path":"${sentryPath}","sha256":"${sha(`${sentryText}\n`)}","list":${sentryText}}\n`);
  const to = path.join(await folder(), "tracker-data");
  const report = await restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket) });
  assert.deepEqual([report.lists, report.skipped, report.matchesManifest], [1, 1, false], "a list added to the bucket by hand is not the scan's");
  await assert.rejects(readFile(path.join(to, sentryPath)), /ENOENT/);
  await readFile(path.join(to, listA));
  // A list whose address cannot be read is skipped the same way: it cannot be shown to be off those sites.
  const { bucket: other } = await publishedScan();
  const nowhere = JSON.stringify({ source: "nowhere", tools: [] });
  const nowherePath = "lists/ab/other.example.com-abcdefabcdef.json";
  await rewriteBundle(other, (text) => `${text}{"id":"abcdefabcdef","path":"${nowherePath}","sha256":"${sha(`${nowhere}\n`)}","list":${nowhere}}\n`);
  const again = path.join(await folder(), "tracker-data");
  assert.deepEqual((await restore("https://data.example.com", again, { fetchImpl: servedFrom(other) })).skipped, 1);
  await assert.rejects(readFile(path.join(again, nowherePath)), /ENOENT/);
});

/** cosign as it answers a signature that verifies, keeping what it was asked. */
const verifies = (asked: string[][] = []): RunCosign => async (args) => { asked.push(args); return { code: 0, output: "Verified OK" }; };
/** A restore as the Track job makes it. */
const asTracked = async (bucket: string, options: Parameters<typeof restore>[2] = {}) => {
  const to = path.join(await folder(), "tracker-data");
  const quiet = { sleep: async () => undefined, log: () => undefined };
  return { to, restored: restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket), requireSignature: true, cosign: verifies(), retry: quiet, ...options }) };
};
const refusesWhole = async (bucket: string, why: RegExp, options: Parameters<typeof restore>[2] = {}) => {
  const { to, restored } = await asTracked(bucket, options);
  await assert.rejects(restored, why);
  await assert.rejects(readdir(to), /ENOENT/, "nothing was written");
};

test("the scan starts only from a scan signed by the Track workflow, whose files are exactly the ones signed", async () => {
  const signed = () => publishedScan({ signature: "{}" });
  const { bucket } = await signed();
  const asked: string[][] = [];
  const { to, restored } = await asTracked(bucket, { cosign: verifies(asked), repository: "someone/fork" });
  assert.deepEqual(await restored.then(({ matchesManifest, incomplete, verified }) => ({ matchesManifest, incomplete, verified })), { matchesManifest: true, incomplete: false, verified: true });
  assert.equal((await verifyManifest(to, { hashesOnly: true })).ok, true);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]?.slice(3, 9), ["--certificate-identity", "https://github.com/someone/fork/.github/workflows/track.yml@refs/heads/main", "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com", "--certificate-github-workflow-sha", "a".repeat(40)]);
  // The command line says so too, and passes the workflow's own repository.
  const lines: string[] = [];
  const run = (cosign: RunCosign, out: string) => radarMain(["restore", "--from=https://data.example.com", `--to=${out}`, "--require-signature"], { env: { GITHUB_REPOSITORY: "Stackduke/mcp-scanner" }, fetchImpl: servedFrom(bucket), cosign, log: (line) => lines.push(line) });
  assert.equal(await run(verifies(asked), path.join(await folder(), "again")), 0);
  assert.match(lines.join("\n"), /Its signature verified: made by the repository's Track workflow on main\./);
  assert.ok(asked[1]?.includes("https://github.com/Stackduke/mcp-scanner/.github/workflows/track.yml@refs/heads/main"));

  // A signature that does not verify is tried again, since cosign reads Sigstore's keys over the network, then refused.
  let tries = 0;
  await refusesWhole(bucket, /not shown to come from the tracker.*did not verify/, { cosign: async () => { tries += 1; return { code: 1, output: "invalid signature" }; } });
  assert.equal(tries, 3);
  tries = 0;
  await (await asTracked(bucket, { cosign: async () => ((tries += 1) < 3 ? { code: 1, output: "no such host" } : { code: 0, output: "Verified OK" }) })).restored;
  await refusesWhole(bucket, /cosign was not found/, { cosign: async () => ({ code: 127, output: "" }) });
  await refusesWhole((await publishedScan()).bucket, /is not signed/);

  // Someone who can write to the bucket can make scan.json agree with anything, but not the signed manifest.
  const never: RunCosign = async () => assert.fail("refused before the signature is asked about");
  const { bucket: listed } = await signed();
  await rewrite(listed, `snapshots/${scanId}/feed.json`, (text) => text.replace("example", "elsewhere"));
  await refusesWhole(listed, /a file its manifest lists is missing or different/, { cosign: never });
  const { bucket: added } = await signed();
  const other = "https://c.example.com/mcp", otherId = endpointId(other), text = JSON.stringify({ source: other, tools: [] });
  await rewriteBundle(added, (bundle) => `${bundle}{"id":"${otherId}","path":"lists/${otherId.slice(0, 2)}/c.example.com-${otherId}.json","sha256":"${sha(`${text}\n`)}","list":${text}}\n`);
  await refusesWhole(added, /not the folder its manifest describes/, { cosign: never });
  // Nor may a signed scan be passed off as another, newer one.
  const { bucket: renamed } = await signed();
  await rewrite(renamed, `scans/${scanId}/manifest.json`, (manifest) => manifest.replace(started, "2026-11-20T14:29:08.123Z"));
  await refusesWhole(renamed, /its manifest is of another scan/, { cosign: never });
});

test("a vendor kept off since the latest scan does not stop the next one: its list counts in the check, then is left out", async () => {
  const { bucket } = await publishedScan({ signature: "{}" });
  const { to, restored } = await asTracked(bucket, { sites: new Set(["example.com"]) });
  assert.deepEqual(await restored, { scan: scanId, files: 8, lists: 0, skipped: 1, matchesManifest: true, incomplete: true, verified: true });
  await assert.rejects(readFile(path.join(to, listA)), /ENOENT/);
});

test("the README the bucket lacks is allowed for the data branch's last scan alone, known by its manifest's sha256", async () => {
  // A scan of the data branch: the README is in the folder its manifest describes, and never in the bucket.
  const readme = "Radar's data.\n";
  const { dir, bucket } = await publishedScan({ signature: "{}", manifestExtra: { "README.md": readme } });
  // The manifest does not list it, as no scan wrote it.
  const manifestFile = path.join(dir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.files = manifest.files.filter((file: { path: string }) => file.path !== "README.md");
  const text = `${JSON.stringify(manifest)}\n`;
  await rewrite(bucket, `scans/${scanId}/manifest.json`, () => text);
  const branchScan = { id: scanId, manifestSha256: sha(text), readmeSha256: sha(readme) };
  assert.deepEqual(await (await asTracked(bucket, { branchScan })).restored.then(({ matchesManifest, incomplete, verified }) => [matchesManifest, incomplete, verified]), [true, true, true]);
  // Any other scan, and any other README, is refused.
  for (const wrong of [undefined, { ...branchScan, id: lastBranchScan.id }, { ...branchScan, manifestSha256: lastBranchScan.manifestSha256 }, { ...branchScan, readmeSha256: sha("else") }]) {
    await refusesWhole(bucket, /not the folder its manifest describes/, wrong ? { branchScan: wrong } : {});
  }
  // And the rest of that scan's folder is held to its digest as any other's.
  await rewriteBundle(bucket, () => "");
  await refusesWhole(bucket, /missing or different/, { branchScan });
});

test("restore refuses a record that names a file that is not its own, whatever is signed and whether or not it is asked to check", async () => {
  // The first is the reviewer's attack: the next public scan would read the private list as this server's, and name its tools.
  const attacks: Array<[string, (record: Record<string, unknown>) => void]> = [
    ["a private list beside the folder", (record) => { record.file = "../private-data/lists/si/mcp.vendor.example-signed-in-vendor.json"; }],
    ["a path up from lists/", (record) => { record.file = `lists/../../x-${idA}.json`; }],
    ["an absolute path", (record) => { record.file = `/etc/x-${idA}.json`; }],
    ["a file at the top", (record) => { record.file = "feed.json"; }],
    ["another server's list", (record) => { record.file = "lists/ab/b.example.com-abababababab.json"; }],
    ["a deeper path", (record) => { record.file = `lists/${idA.slice(0, 2)}/deeper/a-${idA}.json`; }],
    ["not a path", (record) => { record.file = 7; }],
    ["another address's id", (record) => { record.url = "https://z.example.com/mcp"; }],
    ["a server watched with a sign-in", (record) => { record.signedIn = "vendor"; }],
  ];
  for (const [what, change] of attacks) {
    const { bucket } = await publishedScan({ signature: "{}" });
    await rewriteEndpoints(bucket, change);
    await refusesWhole(bucket, /endpoints\.jsonl line 1 is not a record the tracker writes/, { cosign: async () => assert.fail(what) });
    await refusesWhole(bucket, /endpoints\.jsonl line 1 is not a record the tracker writes/, { requireSignature: false });
  }
});

test("restore asks again for a busy or broken answer, a few times, and says why it gave up", async () => {
  const { bucket } = await publishedScan();
  const serve = servedFrom(bucket);
  const broken = () => Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  const attempt = async (answer: (n: number, key: string) => Response | Error | undefined) => {
    const seen = new Map<string, number>(), waits: number[] = [], lines: string[] = [];
    const fetchImpl = (async (input: URL) => {
      const key = new URL(String(input)).pathname, n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      const given = answer(n, key);
      if (given instanceof Error) throw given;
      return given ?? serve(input);
    }) as typeof fetch;
    const to = path.join(await folder(), "tracker-data");
    const result = await restore("https://data.example.com", to, { fetchImpl, retry: { sleep: async (ms) => { waits.push(ms); }, random: () => 0.5, log: (line) => lines.push(line) } }).catch((error: Error) => error);
    return { result, seen, waits, lines };
  };
  const recovered = await attempt((n, key) => (key.endsWith("feed.json") && n < 5 ? [new Response("", { status: 429, headers: { "retry-after": "3" } }), new Response("", { status: 503 }), new Response("", { status: 522 }), broken()][n - 1] : undefined));
  assert.ok(!(recovered.result instanceof Error), String(recovered.result));
  assert.deepEqual(recovered.waits, [3000, 1000, 2000, 4000]);
  assert.match(recovered.lines[3] as string, /feed\.json failed \(UND_ERR_SOCKET\); attempt 4 of 5, trying again in 4\.0 s\./);
  // A body that breaks off while it arrives is asked for again too.
  const half = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(3)); }, pull(controller) { controller.error(broken()); } }));
  assert.ok(!((await attempt((n, key) => (key.endsWith("lookup.json") && n === 1 ? half() : undefined))).result instanceof Error));
  const down = await attempt(() => new Response("", { status: 503 }));
  assert.match(String(down.result), /GET latest\.json answered 503 on the last of 5 attempts, so nothing was restored/);
  assert.equal(down.seen.get("/latest.json"), 5);
  // An answer about the request itself is final.
  const denied = await attempt(() => new Response("", { status: 403 }));
  assert.match(String(denied.result), /GET latest\.json answered 403\./);
  assert.equal(denied.seen.get("/latest.json"), 1);
});

test("restore refuses a scan with evidence, which it cannot put back yet", async () => {
  const { bucket } = await publishedScan();
  const recordFile = path.join(bucket, "scans", scanId, "scan.json");
  const record = JSON.parse(await readFile(recordFile, "utf8"));
  record.evidence = [evidenceKey(idA, "0".repeat(64))];
  await rm(recordFile);
  await writeFile(recordFile, JSON.stringify(record));
  const to = path.join(await folder(), "tracker-data");
  await assert.rejects(restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket) }), /has evidence/);
  await assert.rejects(readdir(to), /ENOENT/);
});

test("restore writes nothing unless every file matches its sha256", async () => {
  const { bucket } = await publishedScan();
  const to = path.join(await folder(), "tracker-data");
  // A file changed in the bucket (or on the way) after scan.json recorded it.
  const feedFile = path.join(bucket, "snapshots", scanId, "feed.json");
  await rm(feedFile);
  await writeFile(feedFile, "{}\n");
  await assert.rejects(restore("https://data.example.com", to, { fetchImpl: servedFrom(bucket) }), /feed\.json does not match its sha256/);
  await assert.rejects(readdir(to), /ENOENT/);
  // A list line whose text is not what its sha256 says.
  const { bucket: other } = await publishedScan();
  await rewriteBundle(other, (text) => text.replace("read_thing", "read_other"));
  await assert.rejects(restore("https://data.example.com", to, { fetchImpl: servedFrom(other) }), /line 1 does not match its sha256/);
  await assert.rejects(readdir(to), /ENOENT/);
  // A path that would leave the folder, even with a matching sha256.
  const { bucket: third } = await publishedScan();
  const outside = JSON.stringify({ source: urlA, tools: [] });
  await rewriteBundle(third, (text) => `${text}{"id":"${idA}","path":"lists/../escaped.json","sha256":"${sha(`${outside}\n`)}","list":${outside}}\n`);
  await assert.rejects(restore("https://data.example.com", to, { fetchImpl: servedFrom(third) }), /line 2 has a path restore does not take/);
  await assert.rejects(readdir(to), /ENOENT/);
  // The list's text is everything after the fixed prefix, as it stands; a line in another shape is refused.
  assert.equal(readBundleLine(`{"id":"x","path":"lists/ab/a-x.json","sha256":"${"0".repeat(64)}","list":{"a": 1}}`, 1).text, '{"a": 1}');
  assert.throws(() => readBundleLine(`{"path":"lists/ab/a-x.json","id":"x","sha256":"${"0".repeat(64)}","list":{}}`, 1), /not a list line/);
});

test("the pre-flight check passes against a store that behaves as the uploader needs, and catches one that does not", async () => {
  const run = async (options: Parameters<typeof fakeS3>[0], expectLock = false) => {
    const s3 = await fakeS3({ bucket: "radar-preflight", ...options });
    return preflight({ endpoint: s3.endpoint, bucket: "radar-preflight", credentials: s3.credentials, expectLock, now: soon });
  };
  const good = await run({});
  assert.ok(good.ok, good.lines.join("\n"));
  assert.equal(good.lines.length, 12);
  // Under a bucket lock, a create-only PUT to a locked key answers 409; that is expected only when said.
  assert.ok((await run({ locked: true }, true)).ok);
  const lockedUnsaid = await run({ locked: true });
  assert.ok(!lockedUnsaid.ok);
  assert.match(lockedUnsaid.lines.join("\n"), /FAILED: a create-only PUT .* \(got 409: the bucket has a lock rule/);
  assert.ok(!(await run({}, true)).ok);
  // Metadata dropped by the store, or If-Match ignored: each is caught.
  assert.match((await run({ dropMetadata: true })).lines.join("\n"), /FAILED: HEAD answers x-amz-meta-source-sha256/);
  assert.match((await run({ ignoreIfMatch: true })).lines.join("\n"), /FAILED: If-Match with a stale ETag answers 412/);
  // The uploader reads latest.json uncompressed, so its ETag stays strong; a weak one is reported, not a crash.
  const compressing = await run({ weakEtag: "when-compressed" });
  assert.ok(compressing.ok, compressing.lines.join("\n"));
  const weak = (await run({ weakEtag: "always" })).lines.join("\n");
  assert.match(weak, /FAILED: GET latest\.json answers a quoted ETag \(got W\/"[0-9a-f]+"; Content-Encoding none\)/);
  assert.match(weak, /FAILED: If-Match with the current ETag, as GET answered it, succeeds/);
  // A bucket that already holds latest.json, from an earlier run: a weak ETag on the first read is reported too.
  const holding: Parameters<typeof fakeS3>[0] = { bucket: "radar-preflight" };
  const again = await fakeS3(holding);
  const options = (hours: number) => ({ endpoint: again.endpoint, bucket: "radar-preflight", credentials: again.credentials, now: () => new Date(soon().getTime() + hours * 3_600_000) });
  assert.ok((await preflight(options(0))).ok);
  holding.weakEtag = "when-compressed";
  const second = await preflight(options(1));
  assert.ok(second.ok, second.lines.join("\n"));
  holding.weakEtag = "always";
  const third = await preflight(options(2));
  assert.ok(!third.ok);
  assert.match(third.lines.at(-1) as string, /^FAILED: GET latest\.json answers a quoted ETag \(got W\/"[0-9a-f]+"; Content-Encoding none\)$/);
  // It never runs against the real bucket.
  await assert.rejects(preflight({ endpoint: "https://example.com", bucket: "radar", credentials: { accessKeyId: "a", secretAccessKey: "b" } }), /never runs against the bucket radar/);
  let calls = 0;
  const counting: typeof fetch = async () => { calls += 1; return new Response(null, { status: 500 }); };
  const env = { R2_ACCOUNT_ID: "0".repeat(32), R2_ACCESS_KEY_ID: "a", R2_SECRET_ACCESS_KEY: "b" };
  assert.equal(await radarMain(["preflight", "--bucket=radar"], { env, fetchImpl: counting, log: () => undefined }), 2);
  assert.equal(calls, 0);
  const s3 = await fakeS3({ bucket: "radar-preflight" });
  const lines: string[] = [];
  assert.equal(await radarMain(["preflight", "--bucket=radar-preflight", `--endpoint=${s3.endpoint}`], { env: { R2_ACCESS_KEY_ID: "test-key-id", R2_SECRET_ACCESS_KEY: "test-secret" }, log: (line) => lines.push(line), now: soon }), 0);
  assert.match(lines.at(-1) as string, /Every check passed/);
});

// --- Retries: R2 answering 429 or 5xx, or the connection failing ---------------------------------------------

/** Counts the requests per method and key, so a fault can pick the first, second ... of them. */
function counter() {
  const seen = new Map<string, number>();
  return (method: string, key: string) => { const n = (seen.get(`${method} ${key}`) ?? 0) + 1; seen.set(`${method} ${key}`, n); return n; };
}
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function retryPlan() {
  const dir = await folder();
  await writeScan(dir);
  const plan = planScan(await scanInputFromFolder(dir));
  return { dir, plan, feedKey: `snapshots/${scanId}/feed.json`, listed: (plan.objects.find((object) => object.key.startsWith("lists/")) as { key: string }).key };
}

test("a 429 or 5xx is asked again after a wait: full jitter, or what Retry-After says, capped at 60 s", async () => {
  const { plan, feedKey, listed } = await retryPlan();
  const nth = counter();
  const s3 = await fakeS3({ fault: (method, key) => {
    const n = nth(method, key);
    if (method === "HEAD" && key === listed && n <= 2) return { status: 429 };
    if (method === "PUT" && key === feedKey && n === 1) return { status: 429, headers: { "retry-after": "3" } };
    if (method === "PUT" && key === feedKey && n === 2) return { status: 503, headers: { "retry-after": "3600" } };
    return undefined;
  } });
  const report = await publish(plan, s3.store);
  assert.deepEqual([report.written, report.present], [plan.objects.length, 0]);
  assert.equal(s3.requests.filter((request) => request.method === "HEAD" && request.key === listed).length, 3);
  assert.equal(s3.requests.filter((request) => request.method === "PUT" && request.key === feedKey).length, 3);
  // Jitter (drawn as 0.5 here) of 1 s then 2 s; then Retry-After: 3 s, and 3600 s cut to 60 s.
  assert.deepEqual([...s3.waits].sort((a, b) => a - b), [500, 1000, 3000, 60_000]);
  assert.ok(s3.logs.includes(`HEAD ${listed} answered 429; attempt 1 of 8, trying again in 0.5 s.`), s3.logs.join("\n"));
  assert.ok(s3.logs.includes(`PUT ${feedKey} answered 503; attempt 2 of 8, trying again in 60.0 s.`), s3.logs.join("\n"));
  // One short line each: no body from the store, no header, no key material.
  assert.equal(s3.logs.length, 4);
  assert.ok(s3.logs.every((line) => !/SlowDown|test-secret|test-key-id|authorization/i.test(line)), s3.logs.join("\n"));

  // Retry-After as an HTTP date: the wait is the time until then, by the store's clock.
  const dated = await fakeS3({ fault: (method, key) => method === "GET" && key === "latest.json" && nth(method, `dated ${key}`) === 1 ? { status: 429, headers: { "retry-after": "Fri, 27 Nov 2026 10:00:05 GMT" } } : undefined });
  const store = s3Store({ endpoint: dated.endpoint, bucket: "radar", credentials: dated.credentials, retry: dated.retry, now: () => new Date("2026-11-27T10:00:00Z") });
  assert.equal(await store.getPointer(), null);
  assert.deepEqual(dated.waits, [5000]);
});

test("a PUT that landed but answered 503 is asked again, meets 412 (or the bucket lock), and is counted once", async () => {
  for (const locked of [false, true]) {
    const { plan, feedKey } = await retryPlan();
    const nth = counter();
    const s3 = await fakeS3({ locked, fault: (method, key) => method === "PUT" && key === feedKey && nth(method, key) === 1 ? { status: 503, landed: true } : undefined });
    const report = await publish(plan, s3.store);
    // Its own write is found by HEAD with the same sha256: there with this content, so counted as present.
    assert.deepEqual([report.written, report.present], [plan.objects.length - 1, 1], `locked: ${locked}`);
    assert.deepEqual(s3.requests.filter((request) => request.key === feedKey).map((request) => request.method), ["HEAD", "PUT", "PUT", "HEAD"]);
    assert.deepEqual(s3.objects.get(feedKey)?.body, plan.objects.find((object) => object.key === feedKey)?.body);
    assert.equal(JSON.parse(s3.objects.get("latest.json")?.body.toString("utf8") as string).scan, scanId);
  }
});

test("a latest.json PUT that landed but answered 503 ends with latest.json right, not a false conflict", async () => {
  const { plan } = await retryPlan();
  const nth = counter();
  const s3 = await fakeS3({ fault: (method, key) => method === "PUT" && key === "latest.json" && nth(method, key) === 1 ? { status: 503, landed: true } : undefined });
  const report = await publish(plan, s3.store, { now: () => new Date("2026-11-25T15:00:00Z") });
  const pointer = JSON.parse(s3.objects.get("latest.json")?.body.toString("utf8") as string);
  assert.deepEqual(pointer, { layout: 1, scan: scanId, record: `scans/${scanId}/scan.json`, scans: [scanId], withdrawn: [], updatedAt: "2026-11-25T15:00:00.000Z" });
  assert.deepEqual(report.pointer, pointer);
  // The write landed, its retry met 412, latest.json was read again (our own write) and replaced under its ETag.
  assert.deepEqual(s3.requests.filter((request) => request.key === "latest.json").map((request) => request.method), ["GET", "GET", "PUT", "PUT", "GET", "PUT"]);
});

test("a 429 that never clears stops the run after 8 attempts, with a clear error and latest.json not moved", async () => {
  const { plan, listed } = await retryPlan();
  const s3 = await fakeS3({ fault: (method, key) => method === "HEAD" && key === listed ? { status: 429 } : undefined });
  await assert.rejects(publish(plan, s3.store, { concurrency: 1 }), { message: new RegExp(`^HEAD ${escaped(listed)} answered 429 on each of 8 attempts, so the run stopped\\.$`) });
  // A GET's answer keeps its first 200 printable characters, as any other error from the store does.
  const pointerS3 = await fakeS3({ fault: (method, key) => method === "GET" && key === "latest.json" ? { status: 503 } : undefined });
  await assert.rejects(pointerS3.store.getPointer(), { message: "GET latest.json answered 503 on each of 8 attempts, so the run stopped: <Error><Code>SlowDown</Code></Error>" });
  assert.equal(s3.requests.filter((request) => request.method === "HEAD" && request.key === listed).length, 8);
  assert.deepEqual(s3.waits, [500, 1000, 2000, 4000, 8000, 16_000, 30_000]);
  assert.ok(!s3.objects.has("latest.json"));
});

test("a 400 or 403 is final: only 429 and 5xx are asked again", async () => {
  for (const [method, status] of [["HEAD", 403], ["PUT", 400]] as const) {
    const { plan, feedKey } = await retryPlan();
    const nth = counter();
    // A 5xx first, which is retried; then the 4xx, which must stop the run at once.
    const s3 = await fakeS3({ fault: (m, key) => m === method && key === feedKey ? { status: nth(m, key) === 1 ? 503 : status } : undefined });
    await assert.rejects(publish(plan, s3.store), { message: new RegExp(`^${method} ${escaped(feedKey)} answered ${status}: `) });
    assert.equal(s3.requests.filter((request) => request.method === method && request.key === feedKey).length, 2);
    assert.equal(s3.waits.length, 1);
  }
});

test("a connection that fails, breaks while the body arrives, or times out is tried again; other errors are not", async () => {
  const { plan, feedKey, listed } = await retryPlan();
  const s3 = await fakeS3();
  const nth = counter();
  const flaky = (async (input: URL | string, init?: RequestInit) => {
    const key = decodeURIComponent(new URL(String(input)).pathname.slice("/radar/".length));
    const n = nth(init?.method ?? "GET", key);
    if (init?.method === "HEAD" && key === listed && n === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    // The store never answers: the attempt's own timeout fires, as AbortSignal.timeout does.
    if (init?.method === "PUT" && key === feedKey && n === 1) return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const response = await fetch(input, init);
    // latest.json's headers arrive, then the connection breaks while its body does (undici: TypeError "terminated").
    if (init?.method === "GET" && key === "latest.json" && response.status === 200 && nth("broken GET", key) === 1) {
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })); } });
      return new Response(stream, { status: 200, headers: response.headers });
    }
    return response;
  }) as typeof fetch;
  const store = s3Store({ endpoint: s3.endpoint, bucket: "radar", credentials: s3.credentials, retry: { ...s3.retry, timeoutMs: 50 }, fetchImpl: flaky });
  const report = await publish(plan, store);
  assert.equal(report.written, plan.objects.length);
  assert.ok(s3.logs.includes(`HEAD ${listed} failed (TypeError: fetch failed (ECONNRESET)); attempt 1 of 8, trying again in 0.5 s.`), s3.logs.join("\n"));
  assert.ok(s3.logs.includes(`PUT ${feedKey} failed (TimeoutError: The operation was aborted due to timeout); attempt 1 of 8, trying again in 0.5 s.`), s3.logs.join("\n"));
  // The body that broke half way is asked for again, not passed on.
  assert.deepEqual(await store.getPointer(), { body: s3.objects.get("latest.json")?.body, etag: s3.objects.get("latest.json")?.headers.etag });
  assert.ok(s3.logs.includes("GET latest.json failed (TypeError: terminated (UND_ERR_SOCKET)); attempt 1 of 8, trying again in 0.5 s."), s3.logs.join("\n"));
  // publish's two reads (none there yet), then the one that broke and the one asked again.
  assert.equal(s3.requests.filter((request) => request.method === "GET" && request.key === "latest.json").length, 4);

  // A mistake in the request itself is not the network: it is thrown at once. fetch throws a TypeError for a bad
  // header, and "fetch failed" with an undici code for an argument it refuses; neither is retried.
  for (const thrown of [new RangeError("bad request"), new TypeError("Headers.append: \"a\\nb\" is an invalid header value."), new TypeError("fetch failed", { cause: { code: "UND_ERR_INVALID_ARG" } }), new TypeError("fetch failed")]) {
    let calls = 0;
    const broken = s3Store({ endpoint: s3.endpoint, bucket: "radar", credentials: s3.credentials, retry: s3.retry, fetchImpl: (async () => { calls += 1; throw thrown; }) as typeof fetch });
    await assert.rejects(broken.head(listed), thrown);
    assert.equal(calls, 1, thrown.message);
  }
});

test("a Retry-After of 0, in the past, or not an HTTP date never shortens the backoff", async () => {
  const { plan, listed } = await retryPlan();
  const nth = counter();
  const given = ["0", "-5", "1.5", "Thu, 01 Jan 1970 00:00:00 GMT", "2099-01-01T00:00:00Z", "Thursday, 01-Jan-2099 00:00:00 GMT"];
  const s3 = await fakeS3({ fault: (method, key) => {
    if (method !== "HEAD" || key !== listed) return undefined;
    const value = given[nth(method, key) - 1];
    return value === undefined ? undefined : { status: 429, headers: { "retry-after": value } };
  } });
  await publish(plan, s3.store);
  // Each wait is the jitter (drawn as 0.5) of 1 s, 2 s, 4 s ...; never 0, and the far-future non-IMF dates are not taken.
  assert.deepEqual(s3.waits, [500, 1000, 2000, 4000, 8000, 16_000]);
});

test("a latest.json If-Match PUT that landed but answered 503 ends right, on a bucket that already had latest.json", async () => {
  const { dir, plan } = await retryPlan();
  const newerId = "2026-11-26T041700Z";
  const newer = planScan({ ...(await scanInputFromFolder(dir)), id: newerId });
  let armed = false;
  const s3 = await fakeS3({ fault: (method, key) => {
    if (!armed || method !== "PUT" || key !== "latest.json") return undefined;
    armed = false;
    return { status: 503, landed: true };
  } });
  await publish(plan, s3.store, { now: () => new Date("2026-11-25T15:00:00Z") });
  const before = s3.objects.get("latest.json")?.headers.etag;
  s3.requests.length = 0;
  armed = true;
  const report = await publish(newer, s3.store, { now: () => new Date("2026-11-26T05:00:00Z") });
  const pointer = JSON.parse(s3.objects.get("latest.json")?.body.toString("utf8") as string);
  assert.deepEqual(pointer, { layout: 1, scan: newerId, record: `scans/${newerId}/scan.json`, scans: [newerId, scanId], withdrawn: [], updatedAt: "2026-11-26T05:00:00.000Z" });
  assert.deepEqual(report.pointer, pointer);
  // The If-Match write landed; its retry, with the old ETag, met 412; latest.json was read again and replaced under the new one.
  const pointerRequests = s3.requests.filter((request) => request.key === "latest.json");
  assert.deepEqual(pointerRequests.map((request) => request.method), ["GET", "GET", "PUT", "PUT", "GET", "PUT"]);
  const puts = pointerRequests.filter((request) => request.method === "PUT");
  assert.deepEqual(puts.slice(0, 2).map((request) => request.ifMatch), [before, before]);
  assert.notEqual(puts[2]?.ifMatch, before);
  assert.equal(puts[2]?.ifMatch, s3.objects.get("latest.json")?.headers.etag);
});

test("each attempt is signed again, with its own x-amz-date", async () => {
  const { listed } = await retryPlan();
  const nth = counter();
  const s3 = await fakeS3({ fault: (method, key) => method === "HEAD" && key === listed && nth(method, key) <= 2 ? { status: 503 } : undefined });
  let tick = 0;
  // A clock that moves a second each time it is read.
  const store = s3Store({ endpoint: s3.endpoint, bucket: "radar", credentials: s3.credentials, retry: s3.retry, now: () => new Date(Date.UTC(2026, 10, 27, 10, 0, tick++)) });
  assert.equal(await store.head(listed), null);
  const dates = s3.requests.filter((request) => request.key === listed).map((request) => request.amzDate);
  assert.equal(dates.length, 3);
  assert.equal(new Set(dates).size, 3, dates.join(", "));
  // The fake store checked each signature against the date it carried, so each attempt was signed with its own.
  assert.ok(dates.every((date) => /^20261127T1000\d{2}Z$/.test(date ?? "")), dates.join(", "));
});
