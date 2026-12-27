import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lookAgainMinutes } from "../src/track.ts";

/** The daily workflow, read as text: the workflow's own header, and each job's block by name. */
const text = readFileSync(new URL("../.github/workflows/track.yml", import.meta.url), "utf8");
const [header = "", body = ""] = text.split("\njobs:\n");
const jobBlocks = body.split(/\n(?=  [\w-]+:\n)/);
const jobs = new Map(jobBlocks.map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1] as string, block]));
const job = (name: string) => jobs.get(name) ?? assert.fail(`no job ${name}`);

/** A job's own permissions, as "name: level" lines without comments, or null when it sets none. */
function permissionsOf(block: string): string[] | null {
  const match = /\n {4}permissions:\n((?: {6}.*\n| *#.*\n)+)/.exec(block);
  return match ? (match[1] as string).split("\n").map((line) => line.replace(/#.*/, "").trim()).filter(Boolean).sort() : null;
}

test("only the sign job may ask for an identity token, and no job of the workflow can write to the repository", () => {
  assert.deepEqual([...jobs.keys()], ["track", "sign", "upload"]);
  for (const [name, block] of jobs) if (name !== "sign") assert.ok(!block.includes("id-token"), name);
  assert.ok(!header.includes("id-token"), "not at the workflow's level either");
  assert.match(header, /\npermissions:\n {2}contents: read\n\n/, "the workflow's own permissions: read, and nothing else");
  assert.deepEqual(permissionsOf(job("track")), ["contents: read", "issues: write"]);
  assert.deepEqual(permissionsOf(job("sign")), ["contents: read", "id-token: write"]);
  assert.deepEqual(permissionsOf(job("upload")), ["contents: read"]);
  assert.doesNotMatch(text, /\n +contents: write/);
  assert.ok(!/secrets\./.test(job("sign")), "the signing job holds no secrets");
});

test("no job pushes to the data branch or reads it: the one push is the private data's, to its own repository", () => {
  const track = workflow("track.yml");
  assert.deepEqual([...track.code.matchAll(/ push .*/g)].map((match) => match[0]), [' push -q "https://github.com/Stackduke/stackduke-intelligence.git" HEAD:tracker-private']);
  assert.match(stepOf(job("track"), "Commit the private data"), /HEAD:tracker-private\n/);
  assert.doesNotMatch(track.code, /HEAD:data|ref: data\b|data-commit|RADAR_UPLOAD/);
  // Every checkout but the private data's is of the scanner, at the run's own commit.
  assert.deepEqual([...track.code.matchAll(/\n {10}ref: (.+)/g)].map((match) => match[1]), ["tracker-private"]);
});

test("the scan starts from the latest scan in the bucket, only once its signature verified, and never runs without it", () => {
  const track = job("track");
  const restore = stepOf(track, "Restore the latest scan");
  assert.match(restore, /\n {8}id: restore\n {8}if: \$\{\{ !cancelled\(\) \}\}\n {8}timeout-minutes: 5\n {8}run: node src\/radar-cli\.ts restore --from=https:\/\/data\.stackduke\.com --to=tracker-data --require-signature\n/);
  assert.doesNotMatch(restore, /\n {8}(continue-on-error|env):/, "it needs no key, and its failure is not passed over");
  // A scan from an empty folder would be signed and published as the newest, with no history. Steps that run
  // whatever failed before them (!cancelled()) need the check spelled out.
  assert.match(stepOf(track, "Scan"), /\n {8}if: \$\{\{ !cancelled\(\) && steps\.restore\.outcome == 'success' \}\}\n/);
  // cosign is there before the signature is checked, and an outage of the bucket cannot cost the sign-ins.
  const order = ["Renew sign-ins", "Check sign-ins", "Install cosign to check the previous signature", "Restore the latest scan", "Scan"].map((name) => track.indexOf(`- name: ${name}\n`));
  assert.ok(order[0] as number > 0);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  for (const step of track.slice(0, order[3]).split(/\n {6}- /)) assert.doesNotMatch(step.replace(/#.*/g, ""), /tracker-data/, "nothing reads the folder before it is restored");
});

test("only a run on main hands its scan on, so nothing is published that the signature cannot name", () => {
  // Nor does a run from another branch send the private notice, or make the key for, or push, the private data.
  for (const name of ["Private notice", "Key for saving the private data", "Commit the private data", "Check the scan folder holds no links"]) {
    assert.match(stepOf(job("track"), name), /\n {8}if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && /, name);
  }
  assert.match(job("track"), /\n {4}outputs:\n {6}#.*\n {6}scanned: \$\{\{ steps\.hand-on\.outcome == 'success' \}\}\n/);
  assert.match(job("sign"), /\n {4}needs: track\n {4}if: \$\{\{ !cancelled\(\) && needs\.track\.outputs\.scanned == 'true' \}\}\n/);
});

test("the scan's folder is checked before it is signed, and every action is pinned to a full commit", () => {
  const sign = job("sign");
  const order = ["- name: Take the scan from the track job to sign\n", "- name: Check the scan's folder before signing it\n", "- name: Sign the manifest\n", "- name: Hand the signature to the upload job\n"].map((step) => sign.indexOf(step));
  assert.ok(order[0] as number > 0);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "taken, checked, signed, handed on");
  // The artifact is unpacked outside the checkout, whose code this job runs.
  assert.match(sign, /download-artifact@.*\n {8}with:\n {10}name: scan\n {10}path: \$\{\{ runner\.temp \}\}\/scan\n/);
  assert.match(stepOf(sign, "Check the scan's folder before signing it"), /run: node src\/cli\.ts check-before-signing --data="\$RUNNER_TEMP\/scan" --run-id="\$RUN_ID" --folder-only\n {8}env:\n {10}RUN_ID: \$\{\{ github\.run_id \}\}\n/);
  assert.match(sign, /cosign sign-blob --yes --bundle "\$RUNNER_TEMP\/signature\/manifest\.sigstore\.json" "\$RUNNER_TEMP\/scan\/manifest\.json"\n/);
  // cosign is installed whenever the scan runs, so a failed sign-in step cannot make a good signature look bad.
  assert.match(job("track"), /- name: Install cosign to check the previous signature\n {8}if: \$\{\{ !cancelled\(\) \}\}\n/);
  const uses = [...text.matchAll(/uses: (\S+)/g)].map((match) => match[1] as string);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
});

test("the scan's own limits, the restore and the hand-off fit in the track job's time", () => {
  const minutes = (block: string, indent: number) => Number(new RegExp(`\\n {${indent}}timeout-minutes: (\\d+)\\n`).exec(block)?.[1] ?? assert.fail("no limit"));
  const track = job("track");
  const budget = Number(/--budget-minutes=(\d+)/.exec(stepOf(track, "Scan"))?.[1]);
  const longest = minutes(stepOf(track, "Restore the latest scan"), 8) + budget + lookAgainMinutes + minutes(stepOf(track, "Hand the scan on"), 8);
  assert.ok(longest + 5 <= minutes(track, 4), `${longest} minutes and the short steps`);
});

/** Every workflow, read as text: its header, and each job's block by name with comment lines taken out. */
const workflowsFolder = new URL("../.github/workflows/", import.meta.url);
const workflows = new Map(readdirSync(workflowsFolder).filter((name) => name.endsWith(".yml")).map((name) => {
  const code = readFileSync(new URL(name, workflowsFolder), "utf8").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  const [head = "", rest = ""] = code.split("\njobs:\n");
  const blocks = new Map(rest.split(/\n(?=  [\w-]+:\n)/).map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1] as string, block]));
  return [name, { code, head, jobs: blocks }];
}));
const workflow = (name: string) => workflows.get(name) ?? assert.fail(`no workflow ${name}`);
const allJobs = [...workflows].flatMap(([file, { jobs: blocks }]) => [...blocks].map(([name, block]) => ({ where: `${file} ${name}`, block })));
/** The secrets a block names. */
const secretsOf = (block: string) => [...new Set([...block.matchAll(/secrets\.(\w+)/g)].map((match) => match[1] as string))].sort();
/** A step's block, by its name. */
const stepOf = (block: string, name: string) => new RegExp(`- name: ${name}\\n(?: {8}.*\\n?)+`).exec(block)?.[0] ?? assert.fail(`no step ${name}`);

test("the R2 key reaches only the upload and backfill jobs, the scratch bucket's key only the pre-flight job, each from its environment", () => {
  const holding = (pattern: RegExp) => allJobs.filter(({ block }) => pattern.test(block)).map(({ where }) => where).sort();
  const inEnvironment = (name: string) => allJobs.filter(({ block }) => new RegExp(`\\n {4}environment: ${name}\\n`).test(block)).map(({ where }) => where).sort();
  assert.deepEqual(holding(/secrets\.R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/), ["radar-backfill.yml backfill", "track.yml upload"]);
  assert.deepEqual(inEnvironment("r2-upload"), ["radar-backfill.yml backfill", "track.yml upload"]);
  assert.deepEqual(holding(/secrets\.R2_PREFLIGHT_/), ["radar-preflight.yml preflight"]);
  assert.deepEqual(inEnvironment("r2-preflight"), ["radar-preflight.yml preflight"]);
  // No workflow hands a key to every job, or names an environment for all of them.
  for (const [file, { head }] of workflows) assert.doesNotMatch(head, /secrets\.|environment:/, file);
  for (const { where, block } of allJobs.filter(({ block }) => /environment: r2-/.test(block))) {
    // Those keys, and nothing else: no other secret, no write to the repository, no identity token, main only.
    assert.deepEqual(secretsOf(block), where.startsWith("radar-preflight") ? ["R2_PREFLIGHT_ACCESS_KEY_ID", "R2_PREFLIGHT_SECRET_ACCESS_KEY"] : ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"], where);
    assert.deepEqual(permissionsOf(block), ["contents: read"], where);
    assert.doesNotMatch(block, /id-token/, where);
    assert.match(block, /\n {4}if: \$\{\{ (!cancelled\(\) && )?github\.ref == 'refs\/heads\/main'( && |\s*\}\})/, where);
  }
});

test("the track job holds no R2 key and no identity token; the upload job runs on main after signing, and needs the signature", () => {
  assert.doesNotMatch(job("track"), /R2_|r2-|id-token/);
  const upload = workflow("track.yml").jobs.get("upload") ?? assert.fail("no upload job");
  assert.match(upload, /\n {4}needs: \[track, sign\]\n {4}if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && needs\.sign\.result == 'success' \}\}\n/);
  assert.match(upload, /\n {8}run: node src\/radar-cli\.ts publish --data="\$RUNNER_TEMP\/scan" --require-signature --bucket=radar\n/);
  // The artifacts are unpacked outside the checkout, and only the signature file is copied in; nothing from them is run.
  assert.match(upload, /name: scan\n {10}path: \$\{\{ runner\.temp \}\}\/scan\n/);
  assert.match(upload, /name: manifest-signature\n {10}path: \$\{\{ runner\.temp \}\}\/signature\n/);
  assert.match(upload, /cp "\$RUNNER_TEMP\/signature\/manifest\.sigstore\.json" "\$RUNNER_TEMP\/scan\/manifest\.sigstore\.json"/);
  // The scan is handed on whenever it succeeded and its folder holds no link. The artifact is its only copy until it
  // is published, so a failure in either step fails the run; it cannot hang the job.
  const handOff = stepOf(job("track"), "Hand the scan on");
  assert.match(handOff, /\n {8}id: hand-on\n {8}if: \$\{\{ !cancelled\(\) && steps\.no-links\.outcome == 'success' \}\}\n {8}timeout-minutes: 10\n/);
  const noLinks = stepOf(job("track"), "Check the scan folder holds no links");
  assert.match(noLinks, /id: no-links\n {8}if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' && steps\.scan\.outcome == 'success' \}\}\n/);
  assert.doesNotMatch(handOff + noLinks, /continue-on-error/);
  // After the sign-in issues, so a slow artifact service can never cost them; before the sign-ins are forgotten.
  const order = ["Tell a person about sign-ins", "Check the scan folder holds no links", "Hand the scan on", "Forget the sign-ins"].map((name) => job("track").indexOf(`- name: ${name}\n`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order[0] as number > 0);
  // The link check itself, run as the workflow runs it: a link anywhere fails it.
  const script = /run: (.+)\n/.exec(noLinks)?.[1] ?? assert.fail("no script");
  const scratch = mkdtempSync(path.join(tmpdir(), "links-"));
  try {
    mkdirSync(path.join(scratch, "tracker-data", "lists", "ab"), { recursive: true });
    writeFileSync(path.join(scratch, "tracker-data", "lists", "ab", "a.json"), "{}\n");
    const run = () => spawnSync("bash", ["-e", "-c", script], { cwd: scratch, encoding: "utf8" }).status;
    assert.equal(run(), 0);
    symlinkSync("/etc/hostname", path.join(scratch, "tracker-data", "lists", "ab", "b.json"));
    assert.notEqual(run(), 0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  assert.match(handOff, /\n {10}path: tracker-data\/\n/);
  assert.match(handOff, /include-hidden-files: true/);
  // --unsigned is for a scratch bucket by hand; no workflow uses it.
  for (const [file, { code }] of workflows) assert.doesNotMatch(code, /--unsigned/, file);
});

test("the backfill takes only a full commit SHA on the data branch, and can never cancel a pending scan", () => {
  const { head, jobs: blocks } = workflow("radar-backfill.yml");
  assert.match(head, /\non:\n {2}workflow_dispatch:\n/);
  assert.doesNotMatch(head, /schedule:|push:|pull_request/);
  // Its own group: a second dispatch can only displace a pending backfill, never a pending Track run (GitHub keeps
  // one pending run per group). Overlapping a Track run is safe: keys are create-only, latest.json conditional.
  assert.match(head, /\nconcurrency:\n {2}group: radar-backfill\n {2}cancel-in-progress: false\n/);
  const backfill = blocks.get("backfill") ?? assert.fail("no backfill job");
  // The format is checked first, before anything is checked out.
  const steps = [...backfill.matchAll(/\n {6}- (?:name: (.+)|uses: (\S+))/g)].map((match) => match[1] ?? match[2]);
  assert.equal(steps[0], "Take only a full commit SHA");
  assert.ok(steps.indexOf("Take the commit only if it is on the data branch") < steps.indexOf("Publish the data branch's history to R2"));
  assert.match(stepOf(backfill, "Take the commit only if it is on the data branch"), /run: git merge-base --is-ancestor "\$SHA" origin\/data\n/);
  assert.match(stepOf(backfill, "Publish the data branch's history to R2"), /run: node src\/radar-cli\.ts backfill --repo=\. --ref="\$SHA" --bucket=radar\n/);
  // The input reaches scripts through the environment only, never pasted into one.
  assert.equal([...backfill.matchAll(/inputs\.sha/g)].length, [...backfill.matchAll(/\n {10}SHA: \$\{\{ inputs\.sha \}\}/g)].length);
  // The check itself, run as the workflow runs it.
  const script = /run: \|\n((?: {10}.*\n)+)/.exec(stepOf(backfill, "Take only a full commit SHA"))?.[1]?.replace(/^ {10}/gm, "") ?? assert.fail("no script");
  const accepts = (sha: string) => spawnSync("bash", ["-e", "-c", script], { env: { SHA: sha }, encoding: "utf8" }).status === 0;
  const sha = "4f21632a69097ba48f2ca23a2ee7cfa2731fd82d";
  assert.ok(accepts(sha));
  for (const bad of ["data", "origin/data", "refs/heads/data", "4f21632", sha.toUpperCase(), `${sha}0`, sha.slice(1), `${sha}\n`, `${sha} --all`, `$(echo ${sha})`, ""]) assert.ok(!accepts(bad), JSON.stringify(bad));
});

test("the pre-flight check uses the scratch bucket's own key and bucket, never radar", () => {
  const { code, head } = workflow("radar-preflight.yml");
  assert.match(head, /\non:\n {2}workflow_dispatch:\n/);
  assert.doesNotMatch(head, /schedule:|push:|pull_request/);
  const buckets = [...code.matchAll(/--bucket=(\S+)/g)].map((match) => match[1]);
  assert.ok(buckets.length >= 3);
  for (const bucket of buckets) assert.equal(bucket, "radar-preflight");
  assert.match(code, /preflight --bucket=radar-preflight \$\{LOCK:\+--expect-lock\}\n/);
});

test("every action in the R2 workflows is pinned to a full commit", () => {
  for (const file of ["track.yml", "radar-backfill.yml", "radar-preflight.yml"]) {
    const uses = [...workflow(file).code.matchAll(/uses: (\S+)/g)].map((match) => match[1] as string);
    assert.ok(uses.length > 0, file);
    for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file}: ${action}`);
  }
});

