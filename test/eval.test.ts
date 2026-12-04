import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assessTool } from "../src/authority.ts";
import { methodVersion } from "../src/method.ts";
import { fingerprint } from "../src/snapshot.ts";
import { siteOf } from "../src/tracker.ts";
import { blindView, mergeLabels, numberShuffled } from "../eval/blind-view.ts";
import { cellOf, cells, leading, readSet, score, sensitivity, wilson, type SetEntry, type Weights } from "../eval/score.ts";

const entry = (id: string, name: string, expected: SetEntry["expected"], extra: Partial<SetEntry["tool"]> = {}): SetEntry => ({
  id, server: "https://example.com/mcp", takenOn: "2026-11-01", tool: { name, ...extra }, sampledAs: "read/words", expected, reason: "test",
});

test("both sides are compared on what the tracker leads with", () => {
  assert.deepEqual(leading(["write", "money"]), ["money"]);
  assert.deepEqual(leading(["destructive", "send", "write"]), ["destructive", "send"]);
  assert.deepEqual(leading(["write"]), ["write"]);
  assert.deepEqual(leading(["read"]), ["read"]);
  assert.deepEqual(leading([]), ["unclear"]);
});

test("precision and recall are counted per label", () => {
  const result = score([
    entry("a", "delete_file", ["destructive"]),
    entry("b", "list_files", ["read"]),
    entry("c", "list_and_purge_files", ["destructive"]),
    entry("d", "get_record", ["write"]),
    entry("e", "send_email", ["send"]),
  ]);
  assert.equal(result.size, 5);
  assert.equal(result.right, 4);
  const read = result.byLabel.find((item) => item.label === "read");
  assert.deepEqual([read?.truePositives, read?.falsePositives, read?.falseNegatives], [1, 1, 0]);
  const write = result.byLabel.find((item) => item.label === "write");
  assert.equal(write?.recall.value, 0);
  assert.equal(write?.precision.value, null);
  assert.deepEqual(result.actingShownAsRead.map((row) => row.entry.id), ["d"]);
  assert.deepEqual(result.riskyMissed, []);
  // The one disagreement, d, a writer labelled read, under-warns.
  assert.equal(result.direction.under, 1 / 5);
  assert.equal(result.direction.over + result.direction.noLabel + result.direction.sideways, 0);
});

test("weights count each tool by how common its cell is", () => {
  const set = [
    { ...entry("a", "list_files", ["read"]), sampledAs: "read/words" as const },
    { ...entry("b", "get_thing", ["write"]), sampledAs: "write/words" as const },
  ];
  // Nine read tools for every write tool in the tracker: one right read outweighs one wrong write.
  const result = score(set, { kindCountsInTracker: { read: 90, write: 10 }, toolsSeenByCell: { "read/words": 5, "write/words": 5 } });
  assert.equal(result.right, 1);
  assert.ok(result.agreement.value !== null && Math.abs(result.agreement.value - 0.9) < 1e-9);
  assert.equal(result.inThisSet.value, 0.5);
});

test("a miss among common tools weighs on recall more than a hit among rare ones", () => {
  const set = [
    { ...entry("a", "send_email", ["send"]), sampledAs: "send/words" as const },
    { ...entry("b", "send_sms", ["send"]), sampledAs: "send/words" as const },
    // "ask" reads, but this one posts in public: a send the scanner misses, drawn from the large read cell.
    { ...entry("c", "ask_question", ["send"]), sampledAs: "read/words" as const },
  ];
  const weights = { kindCountsInTracker: { read: 99, send: 1 }, toolsSeenByCell: { "read/words": 1, "send/words": 1 } };
  const plain = score(set).byLabel.find((item) => item.label === "send");
  const weighted = score(set, weights).byLabel.find((item) => item.label === "send");
  assert.ok(plain?.recall.value !== null && Math.abs((plain?.recall.value ?? 0) - 2 / 3) < 1e-9);
  assert.ok((weighted?.recall.value ?? 1) < 0.2, String(weighted?.recall.value));
  assert.ok((weighted?.recall.low ?? 1) <= (weighted?.recall.value ?? 0) && (weighted?.recall.value ?? 1) <= (weighted?.recall.high ?? 0));
  assert.equal(weighted?.precision.value, 1);
});

test("a cell is the kind the tracker leads with and what decided it", () => {
  assert.equal(cellOf({ kind: "money", basis: "server" }), "money/server");
  assert.equal(cellOf({ kind: "send", basis: "name" }), "send/words");
  assert.equal(cellOf({ kind: "write", basis: "description" }), "write/words");
  assert.equal(cellOf({ kind: "unclear", basis: "server" }), "unclear");
});

test("each kind is split between annotations and words as seen while drawing", () => {
  const set = [
    { ...entry("a", "list_files", ["read"]), sampledAs: "read/server" as const },
    { ...entry("b", "get_thing", ["write"]), sampledAs: "read/words" as const },
  ];
  // Nine in ten read tools were decided by annotations: the right one there outweighs the wrong one.
  const result = score(set, { kindCountsInTracker: { read: 100 }, toolsSeenByCell: { "read/server": 90, "read/words": 10 } });
  assert.ok(result.agreement.value !== null && Math.abs(result.agreement.value - 0.9) < 1e-9);
  assert.throws(() => score(set, { kindCountsInTracker: {}, toolsSeenByCell: {} }), /no tool counts/);
});

test("the arguable labels are scored left out and given the scanner's label", () => {
  const set = [entry("a", "delete_file", ["destructive"]), { ...entry("b", "get_record", ["write"]), doubt: "arguable" }];
  const check = sensitivity(set);
  assert.equal(check.doubtful, 1);
  assert.equal(check.withoutDoubtful.size, 1);
  assert.equal(check.doubtfulAsScanner.right, 2);
});

test("the Wilson interval stays inside 0 to 1 and holds the share", () => {
  const [low, high] = wilson(180, 200);
  assert.ok(low > 0.85 && low < 0.9 && high > 0.9 && high < 0.94);
  assert.deepEqual(wilson(0, 0), [0, 1]);
  assert.equal(wilson(10, 10)[1], 1);
});

test("an entry without an expected label or reason is refused", () => {
  assert.throws(() => readSet(JSON.stringify({ ...entry("a", "x", []) })), /expected/);
  assert.throws(() => readSet(JSON.stringify({ ...entry("a", "x", ["read"]), reason: "" })), /reason/);
  assert.throws(() => readSet(JSON.stringify({ ...entry("a", "x", ["maybe" as never]) })), /expected/);
});

test("the blind view shows a tool's name, title, description and arguments, and nothing that gives away its cell or label", () => {
  const set: SetEntry[] = [
    { ...entry("x002", "purge_cache", ["destructive"], { description: "Purges the cache.", annotations: { readOnlyHint: false, destructiveHint: true, title: "Purge cache" }, inputSchema: { type: "object", properties: { scope: { type: "string", description: "What to purge" } }, required: ["scope"] } }), sampledAs: "destructive/server", doubt: "arguable", doubtRank: 1 },
    { ...entry("x001", "list_files", ["read"], { title: "List files" }), sampledAs: "read/words" },
  ];
  const view = blindView(set);
  assert.deepEqual(view.map((tool) => tool.id), ["x001", "x002"]);
  assert.deepEqual(view[1], { id: "x002", name: "purge_cache", title: "Purge cache", description: "Purges the cache.", arguments: [{ name: "scope", type: "string", description: "What to purge", required: true }] });
  const shown = JSON.stringify(view);
  for (const leak of ["readOnlyHint", "destructiveHint", "example.com", "sampledAs", "destructive/server", "expected", "reason", "doubt", "takenOn"]) assert.ok(!shown.includes(leak), leak);
});

test("labels go into a set only when every tool has one, once, with a reason", () => {
  const set = [{ ...entry("x001", "a", []), reason: "" }, { ...entry("x002", "b", []), reason: "" }];
  const merged = mergeLabels(set, [{ id: "x002", expected: ["write"], reason: "Changes b.", doubt: "Could be read.", doubtRank: 1 }, { id: "x001", expected: ["read"], reason: "Reads a." }]);
  assert.deepEqual(merged.map((item) => [item.id, item.expected, item.reason, item.doubt, item.doubtRank]), [["x001", ["read"], "Reads a.", undefined, undefined], ["x002", ["write"], "Changes b.", "Could be read.", 1]]);
  assert.throws(() => mergeLabels(set, [{ id: "x001", expected: ["read"], reason: "r" }]), /not labelled: x002/);
  assert.throws(() => mergeLabels(set, [{ id: "x001", expected: ["read"], reason: "r" }, { id: "x001", expected: ["read"], reason: "r" }]), /twice/);
  assert.throws(() => mergeLabels(set, [{ id: "x009", expected: ["read"], reason: "r" }]), /no such tool/);
  assert.throws(() => mergeLabels(set, [{ id: "x001", expected: ["read"], reason: " " }, { id: "x002", expected: ["read"], reason: "r" }]), /no reason/);
  assert.throws(() => mergeLabels(set, [{ id: "x001", expected: ["maybe" as never], reason: "r" }, { id: "x002", expected: ["read"], reason: "r" }]), /expected/);
  assert.throws(() => readSet(JSON.stringify({ ...entry("a", "x", ["read"]), doubtRank: 0 })), /doubtRank/);
});

test("ids are given in shuffled order, so an id does not say which cell a tool came from", () => {
  let state = 7;
  const next = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
  // Forty tools in cell order: ten from each of four cells.
  const inCellOrder = [...Array(40).keys()].map((index) => ({ cell: Math.floor(index / 10) }));
  const numbered = numberShuffled(inCellOrder, "d", next);
  assert.deepEqual(numbered.map((item) => item.id), [...Array(40).keys()].map((index) => `d${String(index + 1).padStart(3, "0")}`));
  assert.deepEqual(numbered.map((item) => item.item).sort((a, b) => a.cell - b.cell), inCellOrder);
  const cellsInIdOrder = numbered.map((item) => item.item.cell);
  assert.notDeepEqual(cellsInIdOrder, [...cellsInIdOrder].sort((a, b) => a - b));
  // The first ten ids are not all from one cell.
  assert.ok(new Set(cellsInIdOrder.slice(0, 10)).size > 1);
});

test("the committed sets are complete: every tool labelled, with a reason, from a known cell", () => {
  const read = (name: string) => readSet(readFileSync(new URL(`../eval/${name}.jsonl`, import.meta.url), "utf8"));
  for (const set of [read("labels-2026-11"), read("holdout-2026-11"), read("holdout-2026-12")]) {
    assert.ok(set.length >= 190, `only ${set.length} tools`);
    assert.equal(new Set(set.map((item) => item.id)).size, set.length);
    for (const item of set) assert.ok((cells as readonly string[]).includes(item.sampledAs), item.id);
    for (const label of ["read", "write", "destructive", "money", "send"] as const) assert.ok(set.some((item) => item.expected.includes(label)), `no tool expected to be ${label}`);
    assert.equal(score(set).size, set.length);
  }
  // The held-out set shares no server with the set the rules were tuned on.
  const tuned = new Set(read("labels-2026-11").map((item) => item.server));
  assert.deepEqual(read("holdout-2026-11").filter((item) => tuned.has(item.server)).map((item) => item.id), []);
  // The fresh set shares no server and no site with either November set, both of which the rules were tuned on.
  const site = (url: string) => { try { return siteOf(url); } catch { return url; } };
  const seen = [...read("labels-2026-11"), ...read("holdout-2026-11")];
  const servers = new Set(seen.map((item) => item.server)), sites = new Set(seen.map((item) => site(item.server)));
  assert.deepEqual(read("holdout-2026-12").filter((item) => servers.has(item.server) || sites.has(site(item.server))).map((item) => item.id), []);
  // Its 25 most doubtful labels were ranked once, 1 to 25, before it was scored.
  assert.deepEqual(read("holdout-2026-12").flatMap((item) => (item.doubtRank === undefined ? [] : [item.doubtRank])).sort((a, b) => a - b), [...Array(25).keys()].map((index) => index + 1));
});

test("the fresh set records where it came from, the rules its cells came from, and the rules fixed before it was drawn", () => {
  const meta = JSON.parse(readFileSync(new URL("../eval/holdout-2026-12.meta.json", import.meta.url), "utf8")) as { source?: string; cellsBy?: { methodVersion?: string }; rulesFrozenAt?: { commit?: string; methodVersion?: string; rules?: Record<string, string> }; labelsAtFreeze?: Record<string, string>; afterFreeze?: Array<{ change?: string; evidence?: string }> };
  assert.match(meta.source ?? "", /R2 snapshot/);
  assert.equal(meta.cellsBy?.methodVersion, "1.1.0");
  assert.match(meta.rulesFrozenAt?.commit ?? "", /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(meta.rulesFrozenAt?.rules ?? {}).sort(), ["src/authority.ts", "src/method.ts", "src/risk.ts"]);
  for (const fix of meta.afterFreeze ?? []) assert.ok(fix.change && fix.evidence, "each change after the freeze says what it was and what it moved");
  // The figures to quote come from rules fixed before the set was drawn. A new method version means new rules:
  // draw a new set for them, and quote that one.
  assert.equal(meta.rulesFrozenAt?.methodVersion, methodVersion, `The rules are now ${methodVersion}, but the 2026-12 set was drawn for ${meta.rulesFrozenAt?.methodVersion}: draw a new set and quote it.`);
  // A fix made after the freeze may stand only if it moves no tool in this set, so its figures are still those of
  // rules that had not seen it. Record each such fix in afterFreeze.
  const set = readSet(readFileSync(new URL("../eval/holdout-2026-12.jsonl", import.meta.url), "utf8"));
  const now = Object.fromEntries(set.map((entry) => [entry.id, leading(assessTool({ ...entry.tool, hash: fingerprint(entry.tool) }).tool.does).join("+")]));
  assert.equal(Object.keys(meta.labelsAtFreeze ?? {}).length, set.length);
  const moved = set.filter((entry) => now[entry.id] !== meta.labelsAtFreeze?.[entry.id]).map((entry) => `${entry.id}: ${meta.labelsAtFreeze?.[entry.id]} -> ${now[entry.id]}`);
  assert.deepEqual(moved, [], "A rule change since the freeze moves tools in the 2026-12 set, so the set has been seen: score it, say so, and draw a new set for the figures to quote.");
});

test("the README states what the committed sets measure today", () => {
  // When the label rules change, these move: run node eval/score.ts on each set, then update these pins,
  // eval/README.md (figures and the methodVersion they were measured under) and the README's "What it does
  // not do" (the fresh set's figures).
  const rescore = `Re-score all three sets with node eval/score.ts under the current rules (methodVersion ${methodVersion}, src/method.ts), then update these pins, eval/README.md and the README's "What it does not do".`;
  const headline = (name: string) => {
    const set = readSet(readFileSync(new URL(`../eval/${name}.jsonl`, import.meta.url), "utf8"));
    const weights = JSON.parse(readFileSync(new URL(`../eval/${name}.meta.json`, import.meta.url), "utf8")) as Weights;
    const result = score(set, weights);
    const rounded = (value: number | null) => Math.round((value ?? 0) * 100);
    const precision = (label: string) => rounded(result.byLabel.find((item) => item.label === label)?.precision.value ?? null);
    return { overall: rounded(result.agreement.value), labelled: rounded(result.labelled.value), destructive: precision("destructive"), money: precision("money"), send: precision("send"), actingShownAsRead: result.actingShownAsRead.length };
  };
  // The figures are tied to a method version: when it changes, they must be measured again, even if they turn out the same.
  const stated = readFileSync(new URL("../eval/README.md", import.meta.url), "utf8").match(/measured under methodVersion (\d+\.\d+\.\d+)/)?.[1];
  assert.equal(stated, methodVersion, `eval/README.md gives figures measured under methodVersion ${stated ?? "(none stated)"}, but the rules are now ${methodVersion}. ${rescore}`);
  // The fresh set, drawn after the 1.2.0 rules were fixed and labelled before the scanner ran on it: the figures to quote.
  assert.deepEqual(headline("holdout-2026-12"), { overall: 78, labelled: 93, destructive: 46, money: 3, send: 17, actingShownAsRead: 0 }, `The fresh set's figures moved. ${rescore}`);
  // The November held-out set: the 1.2.0 rules were tuned on it, so it no longer measures them fairly.
  assert.deepEqual(headline("holdout-2026-11"), { overall: 81, labelled: 90, destructive: 74, money: 41, send: 71, actingShownAsRead: 0 }, `The November held-out set's figures moved. ${rescore}`);
  // The set the rules were tuned on (the false-alarm fixes of 2 November 2026, #22 and #23, and 1.2.0), so flattering.
  assert.deepEqual(headline("labels-2026-11"), { overall: 82, labelled: 90, destructive: 85, money: 48, send: 57, actingShownAsRead: 1 }, `The tuning set's figures moved. ${rescore}`);
});
