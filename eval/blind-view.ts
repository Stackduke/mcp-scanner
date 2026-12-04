/**
 * Labelling a set blind: what the reader sees, and how their labels go back into the set.
 *
 *   node eval/blind-view.ts view eval/holdout-2026-12.jsonl > view.jsonl
 *   node eval/blind-view.ts merge eval/holdout-2026-12.jsonl labels.jsonl
 *
 * `view` prints one line per tool, in id order: its id, name, title, description and arguments. Nothing
 * else: not the server's annotations (`readOnlyHint` and the like), not the server, not the cell it was
 * drawn from, not any label. The reader labels from that alone, before the scanner is run on the set.
 *
 * `merge` takes one line per tool, `{"id", "expected", "reason", "doubt"?, "doubtRank"?}`, and writes those
 * fields into the set in place. It refuses the whole file if any id is missing, unknown or repeated, any
 * reason is empty or any label unknown, so a set is never left half labelled.
 *
 * Ids are given in shuffled order when a set is drawn (`numberShuffled`), so neither an id nor the order of
 * the lines says which cell a tool came from.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { labels, type Label, type SetEntry } from "./score.ts";

export interface BlindTool {
  id: string;
  name: string;
  title?: string;
  description?: string;
  arguments: Array<{ name: string; type?: string; description?: string; required: boolean }>;
}

export interface GivenLabel { id: string; expected: Label[]; reason: string; doubt?: string; doubtRank?: number }

/** What the reader sees of one tool. */
export function blindTool(entry: SetEntry): BlindTool {
  const tool = entry.tool;
  const schema = (typeof tool.inputSchema === "object" && tool.inputSchema !== null ? tool.inputSchema : {}) as { properties?: Record<string, { type?: unknown; description?: unknown }>; required?: unknown };
  const required = Array.isArray(schema.required) ? schema.required : [];
  const title = typeof tool.title === "string" ? tool.title : typeof tool.annotations?.title === "string" ? tool.annotations.title : undefined;
  return {
    id: entry.id,
    name: tool.name,
    ...(title ? { title } : {}),
    ...(typeof tool.description === "string" ? { description: tool.description } : {}),
    arguments: Object.entries(typeof schema.properties === "object" && schema.properties !== null ? schema.properties : {}).map(([name, property]) => ({
      name,
      ...(typeof property?.type === "string" ? { type: property.type } : Array.isArray(property?.type) ? { type: property.type.join("|") } : {}),
      ...(typeof property?.description === "string" ? { description: property.description } : {}),
      required: required.includes(name),
    })),
  };
}

/** The whole view, in id order. */
export function blindView(entries: SetEntry[]): BlindTool[] {
  return [...entries].sort((a, b) => a.id.localeCompare(b.id)).map(blindTool);
}

/** The set with the reader's labels written in. Throws, changing nothing, on anything missing or unknown. */
export function mergeLabels(entries: SetEntry[], given: GivenLabel[]): SetEntry[] {
  const known = new Set(entries.map((entry) => entry.id));
  const byId = new Map<string, GivenLabel>();
  for (const label of given) {
    if (!known.has(label.id)) throw new Error(`${label.id}: no such tool in the set`);
    if (byId.has(label.id)) throw new Error(`${label.id}: labelled twice`);
    if (!Array.isArray(label.expected) || !label.expected.length || !label.expected.every((item) => labels.includes(item))) throw new Error(`${label.id}: expected must be a list of ${labels.join(", ")}`);
    if (typeof label.reason !== "string" || !label.reason.trim()) throw new Error(`${label.id}: no reason given`);
    if (label.doubtRank !== undefined && !(Number.isInteger(label.doubtRank) && label.doubtRank > 0)) throw new Error(`${label.id}: doubtRank must be a whole number from 1`);
    byId.set(label.id, label);
  }
  const missing = entries.filter((entry) => !byId.has(entry.id)).map((entry) => entry.id);
  if (missing.length) throw new Error(`not labelled: ${missing.join(", ")}`);
  return entries.map((entry) => {
    const label = byId.get(entry.id) as GivenLabel;
    const { doubt: _doubt, doubtRank: _rank, ...rest } = entry;
    return { ...rest, expected: label.expected, reason: label.reason, ...(label.doubt ? { doubt: label.doubt } : {}), ...(label.doubtRank !== undefined ? { doubtRank: label.doubtRank } : {}) };
  });
}

/**
 * Numbers items `<prefix>001` onwards in an order shuffled by `next` (a seeded generator), and returns them
 * sorted by that id. Neither an id nor a line's place then says anything about the order they came in.
 */
export function numberShuffled<T>(items: T[], prefix: string, next: () => number): Array<{ id: string; item: T }> {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy.map((item, index) => ({ id: `${prefix}${String(index + 1).padStart(3, "0")}`, item }));
}

const readLines = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as T);

if (import.meta.main) {
  const [command, setPath, labelsPath] = process.argv.slice(2);
  if (command === "view" && setPath) {
    for (const tool of blindView(readLines<SetEntry>(setPath))) console.log(JSON.stringify(tool));
  } else if (command === "merge" && setPath && labelsPath) {
    const merged = mergeLabels(readLines<SetEntry>(setPath), readLines<GivenLabel>(labelsPath));
    writeFileSync(setPath, `${merged.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    console.log(`${merged.length} labels written into ${setPath}`);
  } else {
    console.error("usage: node eval/blind-view.ts view <set.jsonl> | merge <set.jsonl> <labels.jsonl>");
    process.exit(2);
  }
}
