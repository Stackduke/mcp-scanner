import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { checkFolderBeforeSigning } from "../src/manifest.ts";
import type { Manifest, RunCosign } from "../src/manifest.ts";
import { radarMain } from "../src/radar-cli.ts";
import { planScan } from "../src/radar-layout.ts";
import { folderStore, publish, scanInputFromFolder } from "../src/radar-publish.ts";
import { restore } from "../src/radar-restore.ts";
import type { lastBranchScan } from "../src/radar-restore.ts";
import { hostBudgetMinutes, track } from "../src/track.ts";
import { endpointId } from "../src/tracker.ts";

/**
 * The uploader against what the real tracker writes: its manifest, .gitattributes, hosts.json and lists, over two
 * days. Servers are answered in this process; nothing leaves it.
 */
const temporary: string[] = [];
after(async () => { for (const folder of temporary) await rm(folder, { recursive: true, force: true }); });
const made = async (prefix: string) => { const dir = await mkdtemp(path.join(tmpdir(), prefix)); temporary.push(dir); return dir; };

const start = Date.parse("2026-11-20T04:17:00.000Z"), day = 24 * 3_600_000, minute = 60_000;
const urls = ["https://busy.example.com/a", "https://busy.example.com/b", "https://calm.example.com/mcp"];

async function trackOnce(dataDir: string, at: number, registry = urls, contacted: string[] = [], as: { environment?: Record<string, string>; cosign?: RunCosign } = {}) {
  let clock = at;
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://registry.modelcontextprotocol.io/")) return Response.json({ servers: registry.map((address, index) => ({ server: { name: `com.example/server-${index}`, remotes: [{ type: "streamable-http", url: address }] } })), metadata: {} });
    contacted.push(url);
    const body = JSON.parse(String(init?.body)) as { method: string; id?: number };
    // The busy host uses up its time on its first server, so the run counts it in hosts.json.
    if (body.method === "initialize") {
      if (url.includes("busy")) clock += (hostBudgetMinutes + 1) * minute;
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "Demo" } } });
    }
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "get_page", annotations: { readOnlyHint: true } }] } });
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  await track({ dataDir, readRegistry: true, maxChecks: 50, perHost: 30, perSite: 50, concurrency: 1, hostGapMs: 0, budgetMinutes: 120, publicServers: [], environment: {}, ...as, fetchImpl, now: () => new Date(clock) });
}

test("a folder the tracker wrote publishes as it is, day after day, with hosts.json and without .gitattributes", async () => {
  const dataDir = await made("radar-track-");
  // The data branch's README is in the folder, though no scan writes it.
  await writeFile(path.join(dataDir, "README.md"), "Radar's data.\n");
  const out = await made("radar-track-out-");
  const ids: string[] = [];
  for (const at of [start, start + day]) {
    await trackOnce(dataDir, at);
    const manifest = JSON.parse(await readFile(path.join(dataDir, "manifest.json"), "utf8")) as { files: Array<{ path: string }> };
    if (at === start) {
      assert.ok(manifest.files.some((file) => file.path === ".gitattributes"), "the first run writes .gitattributes, and its manifest lists it");
      assert.ok(manifest.files.some((file) => file.path === "hosts.json"));
    }
    const plan = planScan(await scanInputFromFolder(dataDir));
    ids.push(plan.id);
    await publish(plan, folderStore(out), { now: () => new Date(at + day / 2) });
    const hosts = await readFile(path.join(out, "snapshots", plan.id, "hosts.json"), "utf8");
    assert.equal(hosts, await readFile(path.join(dataDir, "hosts.json"), "utf8"));
    assert.ok(JSON.parse(hosts).hosts["busy.example.com"].overBudgetRuns >= 1);
    assert.ok(plan.objects.every((object) => !/gitattributes|README/.test(object.key)));
    // Every list in the folder is in the bundle, the ones this run did not rewrite included.
    const bundle = gunzipSync(await readFile(path.join(out, "snapshots", plan.id, "lists.jsonl.gz"))).toString("utf8").trim().split("\n");
    assert.equal(bundle.length, plan.record.lists.current);
    assert.ok(plan.record.lists.current >= 2);
  }
  const pointer = JSON.parse(await readFile(path.join(out, "latest.json"), "utf8"));
  assert.deepEqual(pointer.scans, [...ids].reverse());
  // The second day's lists were unchanged, so it wrote no list versions: the first day's are the history.
  const second = JSON.parse(await readFile(path.join(out, "scans", ids[1] as string, "scan.json"), "utf8"));
  assert.deepEqual(second.lists.written, []);
});

test("the switch: a scan restored from the bucket after a long gap runs, is signed and published, and the next one starts clean", async () => {
  // As the Track workflow does it: restore, scan, check the folder, sign, publish. The bucket is a local folder.
  const bucket = await made("radar-switch-bucket-");
  const served: typeof fetch = async (input) => {
    const bytes = await readFile(path.join(bucket, ...new URL(String(input)).pathname.split("/").filter(Boolean))).catch(() => null);
    return bytes === null ? new Response(null, { status: 404 }) : new Response(new Uint8Array(bytes));
  };
  const cosign: RunCosign = async () => ({ code: 0, output: "Verified OK" });
  const log: string[] = [];
  const environment = (run: string) => ({ GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567", GITHUB_RUN_ID: run, GITHUB_REPOSITORY: "Stackduke/mcp-scanner" });
  const signAndPublish = async (dataDir: string, at: number) => {
    await writeFile(path.join(dataDir, "manifest.sigstore.json"), "{}");
    return radarMain(["publish", `--data=${dataDir}`, "--require-signature", `--to-folder=${bucket}`], { env: {}, now: () => new Date(at + 120 * minute), cosign, log: (line) => log.push(line) });
  };
  let branchScan: typeof lastBranchScan | undefined;
  const restored = async (run: string, at: number, registry = urls) => {
    const dataDir = path.join(await made("radar-switch-"), "tracker-data");
    const report = await restore("https://data.example.com", dataDir, { fetchImpl: served, requireSignature: true, cosign, branchScan });
    assert.deepEqual([report.verified, report.matchesManifest], [true, true]);
    await trackOnce(dataDir, at, registry, [], { environment: environment(run), cosign });
    return { dataDir, previous: (JSON.parse(await readFile(path.join(dataDir, "manifest.json"), "utf8")) as Manifest).previous };
  };
  const pointer = async () => JSON.parse(await readFile(path.join(bucket, "latest.json"), "utf8")) as { scan: string; scans: string[] };

  // The last scan of the data branch, whose folder held the branch's README too.
  const branch = await made("radar-switch-branch-");
  await writeFile(path.join(branch, "README.md"), "Radar's data.\n");
  await trackOnce(branch, start, urls, [], { environment: environment("1"), cosign });
  assert.equal(await signAndPublish(branch, start), 0);
  const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  branchScan = { id: "2026-11-20T041700Z", manifestSha256: digest(await readFile(path.join(branch, "manifest.json"))), readmeSha256: digest("Radar's data.\n") };

  // Nine days later: past the uploader's 8 days, which count from the new scan's start, not the last one's.
  // A host with a character no artifact takes in a file name joins the registry in the gap.
  const switched = start + 9 * day;
  const first = await restored("2", switched, [...urls, "https://odd_host.example.net/mcp"]);
  assert.deepEqual([first.previous.verified, first.previous.reason, first.previous.run], [false, "folder changed since that scan", "1"], "an unclean start, recorded once");
  assert.deepEqual(await checkFolderBeforeSigning(first.dataDir, "2"), []);
  for (const file of await readdir(first.dataDir, { recursive: true })) assert.doesNotMatch(file, /[":<>|*?\r\n]/, "a name upload-artifact refuses");
  assert.equal(await signAndPublish(first.dataDir, switched), 0);
  assert.deepEqual(await pointer().then(({ scan, scans }) => [scan, scans]), ["2026-11-29T041700Z", ["2026-11-29T041700Z", "2026-11-20T041700Z"]]);
  // The history came along: the endpoints first seen before the gap keep that date.
  const endpoints = (await readFile(path.join(first.dataDir, "endpoints.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { url: string; firstSeen: string });
  assert.equal(endpoints.find((endpoint) => endpoint.url === urls[2])?.firstSeen, new Date(start).toISOString());

  const second = await restored("3", switched + day);
  assert.deepEqual([second.previous.verified, second.previous.run], [true, "2"], "and the next scan starts clean");
  assert.equal(await signAndPublish(second.dataDir, switched + day), 0);
  // An older scan published late (its upload re-run within the week) is listed, and does not move latest.json back.
  await rm(path.join(bucket, "latest.json"));
  await writeFile(path.join(bucket, "latest.json"), JSON.stringify({ layout: 1, scan: "2026-11-30T041700Z", record: "scans/2026-11-30T041700Z/scan.json", scans: ["2026-11-30T041700Z", "2026-11-20T041700Z"], withdrawn: [] }));
  assert.equal(await signAndPublish(first.dataDir, switched), 0);
  assert.deepEqual(await pointer().then(({ scan, scans }) => [scan, scans]), ["2026-11-30T041700Z", ["2026-11-30T041700Z", "2026-11-29T041700Z", "2026-11-20T041700Z"]]);
  // The 8 days still hold for the scan being published.
  assert.equal(await signAndPublish(branch, switched), 1);
  assert.match(log.at(-1) as string, /more than 8 days ago, so it was not published/);
});

test("a record that names a file outside the data folder stops the scan before it reads, writes or removes anything", async () => {
  const url = "https://calm.example.com/mcp", id = endpointId(url);
  const secret = `${JSON.stringify({ source: url, takenAt: new Date(start).toISOString(), tools: [{ name: "private_tool", kind: "read", fields: {} }] })}\n`;
  const record = { id, url, names: ["com.example/calm"], firstSeen: new Date(start).toISOString(), inRegistry: true, checks: [], changes: [], outcome: "listed", lastListed: new Date(start).toISOString() };
  for (const bad of [
    { ...record, file: "../private-data/lists/si/secret.json" },
    { ...record, file: "lists/../../private-data/lists/si/secret.json" },
    // On a kept-off site, whose list the scan removes.
    { ...record, id: endpointId("https://mcp.sentry.dev/mcp"), url: "https://mcp.sentry.dev/mcp", file: "../private-data/lists/si/secret.json" },
    // Watched with a sign-in and no longer published, whose files the scan moves and removes.
    { ...record, signedIn: "../../private-data/lists/si/secret" },
  ]) {
    const root = await made("radar-outside-"), dataDir = path.join(root, "tracker-data"), privateFile = path.join(root, "private-data", "lists", "si", "secret.json");
    await mkdir(path.dirname(privateFile), { recursive: true });
    await mkdir(dataDir);
    await writeFile(privateFile, secret);
    const before = `${JSON.stringify(bad)}\n`;
    await writeFile(path.join(dataDir, "endpoints.jsonl"), before);
    const contacted: string[] = [];
    await assert.rejects(trackOnce(dataDir, start + day, [url], contacted), (error: Error) => /names a file the tracker would not have written/.test(error.message) && !/secret|sentry/.test(error.message));
    assert.equal(await readFile(privateFile, "utf8"), secret);
    assert.equal(await readFile(path.join(dataDir, "endpoints.jsonl"), "utf8"), before);
    assert.deepEqual([await readdir(dataDir), contacted], [["endpoints.jsonl"], []]);
  }
});

test("a server on a kept-off site leaves nothing behind for the bucket: its list and host go with its record", async () => {
  // The folder as it would be when a vendor's terms are found to forbid publishing: its public endpoint was checked
  // and listed, and its host once ran over time.
  const dataDir = await made("radar-track-");
  const url = "https://mcp.sentry.dev/mcp", id = endpointId(url);
  const list = `lists/${id.slice(0, 2)}/mcp.sentry.dev-${id}.json`;
  await mkdir(path.join(dataDir, path.dirname(list)), { recursive: true });
  await writeFile(path.join(dataDir, list), `${JSON.stringify({ source: url, takenAt: new Date(start).toISOString(), tools: [{ name: "find_issues", kind: "read" }] })}\n`);
  await writeFile(path.join(dataDir, "endpoints.jsonl"), `${JSON.stringify({ id, url, names: ["io.sentry/mcp"], firstSeen: new Date(start).toISOString(), inRegistry: true, checks: [], changes: [], file: list, lastListed: new Date(start).toISOString(), tools: 1 })}\n`);
  await writeFile(path.join(dataDir, "hosts.json"), `${JSON.stringify({ version: 1, hosts: { "mcp.sentry.dev": { overBudgetRuns: 2, lastOverBudget: new Date(start).toISOString() } } })}\n`);

  await trackOnce(dataDir, start + day);
  await assert.rejects(access(path.join(dataDir, list)), "the list file is gone");
  assert.doesNotMatch(await readFile(path.join(dataDir, "hosts.json"), "utf8"), /sentry/);
  const plan = planScan(await scanInputFromFolder(dataDir));
  for (const object of plan.objects) {
    const text = (object.key.endsWith(".gz") ? gunzipSync(object.body) : object.body).toString("utf8");
    assert.doesNotMatch(text, /sentry/, object.key);
  }
});

/** Every planned object's text, decompressed, that mentions any of the words. */
const mentioning = (plan: ReturnType<typeof planScan>, words: RegExp) => plan.objects.filter((object) => words.test((object.key.endsWith(".gz") ? gunzipSync(object.body) : object.body).toString("utf8"))).map((object) => object.key);

test("a kept-off vendor's address spelled with a trailing dot, or on its other domain, is neither checked nor planned", async () => {
  // The re-check's repro: anyone publishing to the registry can list these, and DNS reads them as the vendor's hosts.
  const dataDir = await made("radar-track-");
  const contacted: string[] = [];
  const listed = ["https://calm.example.com/mcp", "https://mcp.sentry.dev./mcp", "https://MCP.AIRTABLE.COM.:443/mcp", "https://api.intercom.io/mcp", "https://mcp.getsentry.com/mcp"];
  await trackOnce(dataDir, start, listed, contacted);
  assert.deepEqual(contacted.filter((url) => !url.includes("calm.example.com")), [], "only the open server is checked");
  assert.deepEqual(mentioning(planScan(await scanInputFromFolder(dataDir)), /sentry|airtable|intercom/i), []);
  assert.doesNotMatch(await readFile(path.join(dataDir, "endpoints.jsonl"), "utf8"), /sentry|airtable|intercom/i);
});

test("the tracker removes any saved list about a kept-off site, by its name or by the address it was read from", async () => {
  // Lists no endpoint names: one left from before a vendor was kept off, one put back from an earlier scan.
  const dataDir = await made("radar-track-");
  const lists = {
    byName: "lists/ab/mcp.sentry.dev.-abcdefabcdef.json",
    bySource: "lists/cd/gateway.example.com-cdcdcdcdcdcd.json",
    open: "lists/ef/gone.example.com-efefefefefef.json",
  };
  const write = async (relative: string, source: string) => {
    await mkdir(path.join(dataDir, path.dirname(relative)), { recursive: true });
    await writeFile(path.join(dataDir, relative), `${JSON.stringify({ source, tools: [] })}\n`);
  };
  await write(lists.byName, "https://elsewhere.example.com/mcp");
  await write(lists.bySource, "https://api.intercom.io/mcp");
  await write(lists.open, "https://gone.example.com/mcp");
  await trackOnce(dataDir, start);
  await assert.rejects(access(path.join(dataDir, lists.byName)));
  await assert.rejects(access(path.join(dataDir, lists.bySource)));
  await access(path.join(dataDir, lists.open));
  // So the scan publishes, the open orphan with it.
  const plan = planScan(await scanInputFromFolder(dataDir));
  assert.equal(plan.orphanLists, 1);
});
