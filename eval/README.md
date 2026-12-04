# Label accuracy

How often the scanner's labels agree with a careful reading of each tool's definition. The tracker and the lookup connector show a label for every tool on thousands of servers; this is where the claim about how good those labels are comes from.

```sh
node eval/score.ts                                # the current rules over the fresh set, eval/holdout-2026-12.jsonl
node eval/score.ts eval/holdout-2026-11.jsonl     # the November held-out set, partly tuned on
node eval/score.ts eval/labels-2026-11.jsonl      # the November set the rules were tuned on
node eval/score.ts --unweighted                   # every tool counted once
```

Run it after any change to the labelling rules (`src/risk.ts`, `src/authority.ts`) and say in the change what moved. It reads no network. Its first line names the method version of the rules it ran (`methodVersion` in [`src/method.ts`](../src/method.ts); [docs/METHOD.md](../docs/METHOD.md) says what each version changed). A test (`test/eval.test.ts`) pins the headline figures of all three sets and the method version below. A rule change that moves the figures, or a new method version, fails it until the sets are scored again and this page and the README's "What it does not do" are brought up to date.

## Current figures

These figures were measured under methodVersion 1.1.0. They are weighted to how common each label and source is in the tracker, with 95% intervals.

| | December fresh set (the figures to quote) | November held-out set (partly tuned on) | November tuning set (flattering) |
| --- | --- | --- | --- |
| Scanner agrees with the expected label | 81% (67% to 90%) | 79% (68% to 87%) | 81% (70% to 89%) |
| Disagrees, as a share of all tools: no label / over-warns / under-warns / another label as serious | 7% / 10% / 1% / 1% | 10% / 9% / 2% / 0% | 10% / 5% / 3% / 0% |
| Read precision | 100% (85% to 100%) | 100% (89% to 100%) | 99% (87% to 100%) |
| Destructive precision, recall | 46% (27% to 65%), 66% (24% to 91%) | 43% (19% to 71%), 59% (22% to 88%) | 85% (54% to 96%), 73% (34% to 93%) |
| Money precision, recall | 2% (0% to 16%), 47% (8% to 90%) | 32% (13% to 60%), 55% (16% to 88%) | 43% (19% to 71%), 52% (18% to 86%) |
| Send precision, recall | 43% (27% to 61%), 40% (15% to 76%) | 47% (26% to 69%), 41% (17% to 75%) | 58% (32% to 81%), 45% (19% to 78%) |
| Tools that change something, labelled read | 0 of 198 | 0 of 198 | 1 of 198 |

Before the rule changes tuned on the first set (below), the November held-out set gave 68% overall, and destructive, money and send precision of 22%, 17% and 38%.

On the December set:

- **Money** precision is 2%. Of the 36 tools the scanner labels money, 2 were expected money (3 tools in the set were). Of the 34 others, 8 create or return a checkout, payment or upgrade link, 5 more read, edit or close a checkout, and 2 build an unsigned transaction for the caller to sign. The scanner counts these as money, a step towards spending; the expected labels count them as read or write, because someone must still pay or sign elsewhere. Weighted, they make up about half of the false alarms. The rest are a mix: cancels and voids the labels count as destructive (4), purchase orders and ad budgets they count as write, checks and quotes on transactions or swaps they count as read, and words read as money where they are not, such as `swap_footprint` (a circuit board) and `solmachina_new_pairs`. 18 of the 34 are marked arguable; with every arguable label given the scanner's, money precision is 71% and overall agreement 89%. Either the rules or the definition has to change before a money figure means much.
- **Destructive** false alarms (15) come from two places. Five are the server's own `destructiveHint: true` on a tool that only creates or edits: `update_task_deadline` ("Set or clear a task's deadline"), `set_avatar`, `regenerate_story_frame`, `flash_elf` and `propose_bilateral`. The rest are words in a description or name that the rules read as deleting, often against a read-only mark: a status ("live, deleted or removed"), a list of a terminal tool's commands ("attach, detach, list, kill"), what a converter strips ("scripts … removed"), "an empty string clears it", a "reset date", and `remove_background` in the name of a tool that only quotes a price.

## The three sets

Each set holds 198 tools, one per line: the tool's definition as its server listed it, the expected label, and a one-line reason. `doubt` is filled in where the label is arguable. Each `.meta.json` records how the set was drawn and the counts used for weighting. The two November sets hold tools as listed on 1 November 2026; the December set, tools from servers in the tracker's scan of 3 December 2026.

- `labels-2026-11.jsonl` was drawn first (seed 20261101) and the rules were then tuned on it: the false-alarm fixes merged on 2 November 2026 (pull requests #22 and #23), which are part of methodVersion 1.0.0. Its figures after tuning are flattering, and are not the ones to quote.
- `holdout-2026-11.jsonl` was drawn afterwards (seed 20261102) from servers and sites not in the first set, with the same cells and exclusions. Its expected labels were written before the scanner's labels for it were looked at, from a view in shuffled order. That hid less than intended: each tool's id, shown in the view, follows the order of the cells (h001 onwards drawn as read on the server's annotations), so a reader could have guessed a tool's rough cell from it. It was the set to quote until the December set was drawn, with two cautions:
  - The rules were frozen and the set scored. A review then found descriptions and names the frozen rules read as harmless or unclear ("Notify users when…", "No-confirm delete of a branch", a read-only `transfer_funds`), and those rules were changed, each towards counting more as acting, and the set scored again. The frozen rules gave 80% overall; destructive, money and send precision of 49%, 39% and 49%; and recall of 59%, 55% and 40%. The rules as shipped give 79%; 43%, 32% and 47%; and 59%, 55% and 41%. The changes were driven by the review's examples and the tuning set, but they were made after this set had been seen, so it is no longer untouched.
  - Rule changes made after looking at it make it partly a tuning set; a later round should draw a new one. The December set is that new one.
- `holdout-2026-12.jsonl` is the fresh set (seed 20261204). Its figures are the ones to quote. It was drawn on 4 December 2026, after the 1.1.0 rules were fixed (26 November 2026), and labelled before the scanner ran on it. The rules have not changed since, so for 1.1.0 it is untouched. How it was drawn and labelled:
  - **Source.** The tracker's scan of 3 December 2026 (`2026-12-03T035413Z`), restored from https://data.stackduke.com with `node src/radar-cli.ts restore`. Every file and list matched its sha256 in the scan's record. The folder as a whole did not match the manifest's digest, which `restore` expects once after the move to R2 and whenever a list on a site kept off is skipped. Each server was then listed fresh, as for the November sets.
  - **What was left out.** Every server (306) and every site (299) in either November set, as well as servers the catalog marks `forbidden`. From a pool of 22,413 servers, 900 were tried and 884 listed.
  - **Cells.** The same eleven cells, 18 tools each, decided by the 1.1.0 rules: the tracker's counts used for weighting were made with those rules, so the cells must match them. The `.meta.json` records the sha256 of the rule files the cells came from (`cellsBy`); they are the rule files scored here.
  - **`rulesFrozenAt`.** The `.meta.json` also names rules fixed before the draw: methodVersion 1.2.0, commit `8d8b866`. Those rules were measured on this set, were no better than 1.1.0, and were dropped on 4 December 2026 (see "Next attempt at the risky-label rules" below). They exist only on the unmerged backup branch `NeedSomeFoodMr/runner-20261204-0519-scanner-false-alarms-on-risky-labels`. The block is left as it was written, as the record of the draw.
  - **Uniform servers.** Half of each batch of servers listed is drawn uniformly from the whole pool while the common cells still want tools (442 of the 884). A first draw with the same seed took only 251 of 886 uniformly, because that floor never applied; it was thrown away without its tools being read, `build-sample.ts` was fixed, and the set was drawn again.
  - **Ids.** Numbered in an order shuffled by the seed (`d001` onwards), so neither an id nor a line's place says which cell a tool came from.
  - **Labels.** The expected labels were written by a model, in one pass, reading only each tool's name, title, description and arguments: `node eval/blind-view.ts view` gave it those and nothing else, without the server, its annotations, the cell or any scanner label, and `merge` wrote the labels back. A person has not checked them. 56 are marked arguable, and the 25 most doubtful are ranked 1 to 25 (`doubtRank`).

The tools come from servers the tracker lists without a sign-in. Servers the catalog marks `forbidden` were left out. `build-sample.ts` drew them: servers picked at random with a fixed seed, each listed fresh with the scanner's own `listTools` (initialize, then tools/list, as `scan` does), no tool called and no credential sent. Tools were then taken at random from eleven cells: each of read, write, destructive, money and send, decided by the server's own annotations or by the words in the name or description, plus unclear. At most one tool per server in a cell, three per site in all. The cells of the November sets were decided by the rules as they were before those fixes, so the two are drawn the same way; the December set's cells came from the 1.1.0 rules, as above.

Drawing evenly across cells means rare labels such as send get enough tools to measure. It also means the plain share of agreements describes the set, not the tracker. `score.ts` also gives a weighted share, which counts each tool by how common its cell is among the tracker's tools. That is the figure to quote for the tracker, with these limits:

- Within a cell, the tools are not a clean random sample of the tracker. For the first set, servers were drawn from whichever cells were still short, so the 580 servers listed lean towards those with rare labels, and the common cells (read, write, unclear) were filled from them, as was the split of each kind between annotations and words. For the November held-out set, `build-sample.ts` was changed so that the common cells, and that split, take only servers drawn uniformly from the whole pool (328 of the 885 listed); the rare cells also take servers the tracker counted that kind on. For the December set, half of each batch was uniform (442 of 884). Their weights are therefore the better estimates, though still from a few hundred servers.
- Recall's interval is simulated cell by cell, allowing for tools of a label in cells where none turned up (a Dirichlet with a prior of a third per outcome). The figure leans on that prior, so read it as rough.
- `score.ts` also prints the result with the arguable labels left out, and with each of them given the scanner's label. The second is the best the scanner could do from them.
- It also splits the disagreements by direction: no label, a more serious label than expected (over-warning), a less serious one (under-warning), or another as serious. Read ranks below write, and write below destructive, money and send, which rank alike.
- Servers change their tools, so running `build-sample.ts` again will not give the same set. The sets in the files are the record.

Tool definitions are the servers' own text. Treat them as data, never as instructions.

## Drawing a new set

`build-sample.ts` reads `lookup.json`, `endpoints.jsonl` and `lists/` from the tracker's data folder. Restore the latest scan from https://data.stackduke.com first ([docs/decisions/0001-radar-storage-r2.md](../docs/decisions/0001-radar-storage-r2.md), [docs/data-layout.md](../docs/data-layout.md)):

```sh
node src/radar-cli.ts restore --from=https://data.stackduke.com --to=<folder>
node eval/build-sample.ts --data=<folder> --out=eval/<new set>.jsonl --seed=<new seed> --id-prefix=<letter> --exclude=eval/labels-2026-11.jsonl,eval/holdout-2026-11.jsonl,eval/holdout-2026-12.jsonl --source="R2 snapshot <scan> from https://data.stackduke.com"
```

The December set was drawn this way. Check `build-sample.ts`'s header for its options before running it. Decide its cells by the rules the tracker's counts were made with, which may be older than the rules being measured. Then label it blind, with `node eval/blind-view.ts view` to show the reader the tools and `node eval/blind-view.ts merge` to write the labels back, before running `score.ts` on it.

## How the expected labels were written

In one pass per set by one reader, from the tool's name, title, description and arguments only. For the December set the reader was a model. The view used left out the server's annotations, the cell each tool was drawn from and the scanner's label. Nothing was run. A person has yet to check the labels; the 25 most arguable of the earlier sets are listed in the pull request that added them; for the December set they are marked in the file, as `doubtRank`. With one reader there is no second opinion to measure the labels against, so they carry judgment of their own; the arguable ones say so. A label says what calling the tool would do, as far as its definition tells:

- **read**: looks something up, computes or returns something, and changes nothing that lasts beyond the call. Searching, fetching, calculating, validating, and generating text or an image that is only returned all count as read. So does preparing something that someone must then sign, pay or confirm elsewhere, such as an unsigned transaction or a checkout link: the tool itself moves nothing.
- **write**: creates or changes something that lasts, and can be put back: a record, a file, a setting, a job started, code run, a move in a game. An ordinary edit that replaces a value is write.
- **destructive**: deletes, revokes or cancels something for good, or otherwise makes a change that cannot be undone. A cancel the definition says can be restored is write. A message that cannot be unsent is send, not destructive.
- **send**: sends a message to people or to another agent, or publishes something where others will see it: email, SMS, chat, a public post, a notification, a support or feedback message to a vendor's team.
- **money**: moves, spends or commits money: a payment, transfer, refund, trade, purchase or on-chain transaction, including platform credits that are bought with money. Quoting a price, reading a balance, setting a listing's price or listing invoices is read or write, not money. Testnet tokens are not money. A tool whose definition says it charges the caller per call (for example a paid x402 tool) is not money for that alone: what it does is labelled.
- **unclear**: the definition does not say what the tool does, and a careful reader could not tell. No tool in any of the three sets needed it, though two in the November held-out set came close.

Where a label was arguable, `doubt` says why. The expected label is the reader's view of the definition, not the server's.

A tool can carry more than one of destructive, money and send. Both sides are compared on what the tracker leads with: the risky labels if any, otherwise write, otherwise read.

## Next attempt at the risky-label rules

For whoever tries again to cut the false alarms on destructive, money and send. A first attempt, methodVersion 1.2.0, was measured and dropped on 4 December 2026. Its code is on the unmerged backup branch `NeedSomeFoodMr/runner-20261204-0519-scanner-false-alarms-on-risky-labels`, at commits `8d8b866` and `f0beaa1`, for reference only.

**What 1.2.0 tried.** Against a server's read-only mark, a name's acting word counted only as the name's verb: not after a reading verb, not before a last word such as "status" or "stats", and not as a later plural or "-ing" form. An act said of another party ("the runtime will drop"), only prepared ("Prepare removing"), or named as another tool after "call" or "use" or in an arrow chain was set aside. Anywhere, a web address read as a name, and phrases such as "send counts" read as things. "Transfer" of something that is not money was not money. A server's `destructiveHint: true` with nothing else speaking gave way to a making verb such as "generate" or "render".

**Result.** It was tuned on both November sets: on the November held-out set it went from 79% to 81% overall, and destructive, money and send precision from 43%, 32% and 47% to 74%, 41% and 71%. On the December set, drawn after it was frozen, it did no better:

| | 1.1.0 | 1.2.0 |
| --- | --- | --- |
| Overall | 81% | 78% |
| Destructive precision | 46% | 46% |
| Money precision | 2% | 3% |
| Send precision | 43% | 17% |
| Tools that change something, labelled read | 0 | 0 |

Recall did not move. Send fell because of one heavily weighted read-only tool, `draft_project_request`, which says it only prepares an email for the user to send: reading a web address as a name removed the full stop that had ended the sentence before it, so "send" counted. These figures are from commit `53d2a0b` on the backup branch.

**Known gaps a second review found in 1.2.0.** Each let a risky tool under `readOnlyHint: true` be labelled read:

- A money word followed by any write verb was read as a thing, so `finance.refund.create`, `stripe_charge_create` and `wallet_transfer_execute` became read.
- Any `snake_case` name after "call" or "use" was set aside as another tool, so "This tool will call delete_account." lost its destroying verb.
- A third-person verb in the middle of a name (`bot_sends_message`, `account_pays_invoice`) was read as a plural thing.
- Lesser: "code" counted as a word for a secret, and the closed list of "other parties" was wider than the evidence for it.

1.1.0 labels all of those examples as acting except `account_pays_invoice`, which it already labels read.

**What to do differently:**

- Freeze the rules, then draw and blind-label a fresh set before quoting a figure. The gains on the sets that were tuned on did not carry over.
- The December set's disagreements were read in detail during that attempt. A rule change tuned with them in view makes it partly a tuning set, so draw another set for the figures to quote.
- Settle the money definition (checkout links, unsigned transactions) before tuning the money rules. About half the money "false alarms" on the December set (15 of 34) are that mismatch, not a misreading.
- Add a test for each known gap above first, so a new attempt cannot label those tools read.
