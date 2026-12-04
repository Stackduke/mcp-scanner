# Label accuracy

How often the scanner's labels agree with a careful reading of each tool's definition. The tracker and the lookup connector show a label for every tool on thousands of servers; this is where the claim about how good those labels are comes from.

```sh
node eval/score.ts                                # the current rules over the fresh set, eval/holdout-2026-12.jsonl
node eval/score.ts eval/holdout-2026-11.jsonl     # the November held-out set, tuned on for 1.2.0
node eval/score.ts eval/labels-2026-11.jsonl      # the first set the rules were tuned on
node eval/score.ts --unweighted                   # every tool counted once
```

Run it after any change to the labelling rules (`src/risk.ts`, `src/authority.ts`) and say in the change what moved. It reads no network. Its first line names the method version of the rules it ran (`methodVersion` in [`src/method.ts`](../src/method.ts); [docs/METHOD.md](../docs/METHOD.md) says what each version changed). A test (`test/eval.test.ts`) pins the headline figures of all three sets and the method version below. A rule change that moves the figures, or a new method version, fails it until the sets are scored again and this page and the README's "What it does not do" are brought up to date.

## Current figures

These figures were measured under methodVersion 1.2.0. They are weighted to how common each label and source is in the tracker, with 95% intervals.

| | Fresh set, December (the figures to quote) | November held-out set (tuned on) | November tuning set (tuned on) |
| --- | --- | --- | --- |
| Scanner agrees with the expected label | 78% (64% to 88%) | 81% (69% to 89%) | 82% (70% to 89%) |
| Disagrees, as a share of all tools: no label / over-warns / under-warns / another label as serious | 7% / 13% / 1% / 1% | 10% / 7% / 2% / 0% | 10% / 5% / 3% / 0% |
| Read precision | 100% (84% to 100%) | 100% (89% to 100%) | 99% (87% to 100%) |
| Destructive precision, recall | 46% (27% to 65%), 66% (24% to 91%) | 74% (36% to 93%), 59% (22% to 88%) | 85% (54% to 96%), 73% (34% to 93%) |
| Money precision, recall | 3% (0% to 17%), 47% (8% to 90%) | 41% (17% to 71%), 55% (16% to 88%) | 48% (22% to 76%), 52% (18% to 86%) |
| Send precision, recall | 17% (2% to 71%), 40% (15% to 76%) | 71% (46% to 88%), 41% (17% to 75%) | 57% (31% to 79%), 45% (19% to 78%) |
| Tools that change something, labelled read | 0 of 198 | 0 of 198 | 1 of 198 |

Under methodVersion 1.1.0, the rules before this round:

| | Fresh set, December | November held-out set | November tuning set |
| --- | --- | --- | --- |
| Scanner agrees with the expected label | 81% (67% to 90%) | 79% (68% to 87%) | 81% (70% to 89%) |
| Destructive, money and send precision | 46%, 2%, 43% | 43%, 32%, 47% | 85%, 43%, 58% |
| Destructive, money and send recall | 66%, 47%, 40% | 59%, 55%, 41% | 73%, 52%, 45% |
| Tools that change something, labelled read | 0 | 0 | 1 |

Before the rule changes tuned on the first set (below), the November held-out set gave 68% overall, and destructive, money and send precision of 22%, 17% and 38%.

Recall is the same under both versions on all three sets. The 1.2.0 changes were tuned on both November sets, and the gains there did not carry over to the fresh set:

- **Send** fell from 43% to 17% because of one tool. `draft_project_request` is marked read-only by its server and says it only prepares an email "ready for the user to review and send"; 1.2.0 reads a web address as a name, which removed the full stop that used to end the sentence early, so "send" now counts and the tool is labelled send. The fault underneath is older: 1.1.0 already counts the user's act ("for the user to … send") as the tool's, and the full stop only hid it here. It was drawn from the most common cell (read on the server's annotations), so it counts for about 3% of the tracker on its own. The interval says how little the figure rests on.
- **Money** has three causes, and the rules are at fault for most of them. Of the 34 tools the scanner labels money, 2 were expected money. Of the other 32:
  - About 10 are a difference of definitions: 8 create or return a checkout, payment or upgrade link, and 2 build an unsigned transaction for the caller to sign. The scanner counts these as money, a step towards spending; the expected labels count them as read, because someone must still pay elsewhere. They are 7 of the 16 false alarms drawn from the money cells on the server's annotations, which weigh most.
  - 4 cancel, void or withdraw something (an order, an invoice, a transaction, a controller), where destructive was expected.
  - The other 18 are mostly misreads by the scanner: a swap quote, a swap's status, a checkout's details, new liquidity pools, footprints swapped in a circuit board, transaction screens, a check whether a transaction would go through, and the like.
  
  17 of the 32 are marked arguable, and with every arguable label given the scanner's, money precision is 73%; that measures how many the reader marked doubtful, not how many are links. The blind reader expected money for only 3 of the 198 tools, so the figure rests heavily on one reader's reading of the definitions. Both the rules and the definition of a link need work before a money figure means much.
- **Destructive** did not move: the false alarms here come from description words the 1.2.0 changes did not touch, such as a list of a terminal tool's commands ("attach, detach, list, kill"), a status ("deleted or removed"), "Set or clear", "reset: true", and the spec's default `destructiveHint: true` on its own.

## The three sets

Each set holds 198 tools, one per line: the tool's definition as its server listed it, the expected label, and a one-line reason. `doubt` is filled in where the label is arguable. Each `.meta.json` records how the set was drawn and the counts used for weighting. The two November sets hold tools as listed on 1 November 2026. The December set's servers come from the tracker's scan of 3 December 2026, and their tools as listed fresh on 4 December 2026: the tracker keeps only hashes of each definition.

- `labels-2026-11.jsonl` was drawn first (seed 20261101) and the rules were then tuned on it: the false-alarm fixes merged on 2 November 2026 (pull requests #22 and #23), which are part of methodVersion 1.0.0. Its figures after tuning are flattering, and are not the ones to quote.
- `holdout-2026-11.jsonl` was drawn afterwards (seed 20261102) from servers and sites not in the first set, with the same cells and exclusions. Its expected labels were written before the scanner's labels for it were looked at, from a view in shuffled order. That hid less than intended: each tool's id, shown in the view, follows the order of the cells (h001 onwards drawn as read on the server's annotations), so a reader could have guessed a tool's rough cell from it. Its figures were the ones to quote until the December set, with these cautions:
  - The rules were frozen and the set scored. A review then found descriptions and names the frozen rules read as harmless or unclear ("Notify users when…", "No-confirm delete of a branch", a read-only `transfer_funds`), and those rules were changed, each towards counting more as acting, and the set scored again. The frozen rules gave 80% overall; destructive, money and send precision of 49%, 39% and 49%; and recall of 59%, 55% and 40%. The rules as shipped give 79%; 43%, 32% and 47%; and 59%, 55% and 41%. The changes were driven by the review's examples and the tuning set, but they were made after this set had been seen, so it is no longer untouched.
  - Rule changes made after looking at it make it partly a tuning set; a later round should draw a new one.
  - The 1.2.0 changes were then tuned on it as well as on the first set. It now flatters the rules as much as the first set does.
- `holdout-2026-12.jsonl` is the fresh set, drawn after the 1.2.0 rules were fixed (seed 20261204). Its figures are the ones to quote. How it was drawn and labelled:
  - **Source.** The tracker's scan of 3 December 2026 (`2026-12-03T035413Z`), restored from https://data.stackduke.com with `node src/radar-cli.ts restore`. Every file and list matched its sha256 in the scan's record. The folder as a whole did not match the manifest's digest, which `restore` expects once after the move to R2 and whenever a list on a site kept off is skipped. Each server was then listed fresh, as for the November sets.
  - **What was left out.** Every server (306) and every site (299) in either November set, as well as servers the catalog marks `forbidden`. From a pool of 22,413 servers, 900 were tried and 884 listed.
  - **Cells.** The same eleven cells, 18 tools each, decided by the 1.1.0 rules: the tracker's counts used for weighting were made with those rules, so the cells must match them. The `.meta.json` records the sha256 of the rule files the cells came from (`cellsBy`), and of the 1.2.0 rule files fixed before the draw (`rulesFrozenAt`, commit `8d8b866`). A test fails if a rule change moves any of its tools, or the method version moves past 1.2.0, because the set would then have been seen (see "After the freeze").
  - **Uniform servers.** Half of each batch of servers listed is drawn uniformly from the whole pool, and uniform draws go on until the common cells are full and at least half of all servers listed were drawn uniformly (442 of the 884). A first draw with the same seed took only 251 of 886 uniformly, because that floor never applied; it was thrown away without its tools being read, `build-sample.ts` was fixed, and the set was drawn again.
  - **Ids.** Numbered in an order shuffled by the seed (`d001` onwards), so neither an id nor a line's place says which cell a tool came from.
  - **Labels.** Written blind, before the set was scored (the 1.1.0 rules had only placed each tool in its cell, which the reader did not see): `node eval/blind-view.ts view` gave the reader each tool's id, name, title, description and arguments only, without the server, its annotations, the cell or any label, and `merge` wrote the labels back. The reader was one model, in one pass, with the definitions below; a person has not checked the labels. 56 are marked arguable, and the reader ranked the 25 most doubtful 1 to 25 (`doubtRank`). Several arguable labels in the money cells are outside those 25 and deserve a look too.
  - **After the freeze.** A review of the frozen rules found wordings 1.2.0 read as harmless that 1.1.0 caught ("the database will permanently delete…", `query_withdraw`, `account_deletes`, `purchase_status_publish`). Those rules were narrowed back after the set was scored. The fixes move no tool in any of the three sets, so the figures are unchanged. The `.meta.json` records the scanner's label for every tool at the freeze (`labelsAtFreeze`) and each later fix (`afterFreeze`), and a test fails if a rule change moves any tool in the set.

The tools come from servers the tracker lists without a sign-in. Servers the catalog marks `forbidden` were left out. `build-sample.ts` drew them: servers picked at random with a fixed seed, each listed fresh with the scanner's own `listTools` (initialize, then tools/list, as `scan` does), no tool called and no credential sent. Tools were then taken at random from eleven cells: each of read, write, destructive, money and send, decided by the server's own annotations or by the words in the name or description, plus unclear. At most one tool per server in a cell, three per site in all. The cells of the November sets were decided by the rules as they were before those fixes, so the two are drawn the same way; the December set's cells by the 1.1.0 rules, as above.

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

The December set was drawn this way. Check `build-sample.ts`'s header for its options before running it. Decide its cells by the rules the tracker's counts were made with, which may be older than the rules being measured; the December set was drawn from an export of the commit before the 1.2.0 rules for that reason. Then label it blind with `eval/blind-view.ts` before running `score.ts` on it.

## How the expected labels were written

In one pass per set by one reader, from the tool's name, title, description and arguments only. For the December set the reader was a model. The view used left out the server's annotations, the cell each tool was drawn from and the scanner's label. Nothing was run. A person has yet to check the labels; the 25 most arguable of each set are listed in the pull request that added it (for the December set, also in the file, as `doubtRank`). With one reader there is no second opinion to measure the labels against, so they carry judgment of their own; the arguable ones say so. A label says what calling the tool would do, as far as its definition tells:

- **read**: looks something up, computes or returns something, and changes nothing that lasts beyond the call. Searching, fetching, calculating, validating, and generating text or an image that is only returned all count as read. So does preparing something that someone must then sign, pay or confirm elsewhere, such as an unsigned transaction or a checkout link: the tool itself moves nothing.
- **write**: creates or changes something that lasts, and can be put back: a record, a file, a setting, a job started, code run, a move in a game. An ordinary edit that replaces a value is write.
- **destructive**: deletes, revokes or cancels something for good, or otherwise makes a change that cannot be undone. A cancel the definition says can be restored is write. A message that cannot be unsent is send, not destructive.
- **send**: sends a message to people or to another agent, or publishes something where others will see it: email, SMS, chat, a public post, a notification, a support or feedback message to a vendor's team.
- **money**: moves, spends or commits money: a payment, transfer, refund, trade, purchase or on-chain transaction, including platform credits that are bought with money. Quoting a price, reading a balance, setting a listing's price or listing invoices is read or write, not money. Testnet tokens are not money. A tool whose definition says it charges the caller per call (for example a paid x402 tool) is not money for that alone: what it does is labelled.
- **unclear**: the definition does not say what the tool does, and a careful reader could not tell. No tool in the November sets needed it, though two in the held-out set came close.

Where a label was arguable, `doubt` says why. The expected label is the reader's view of the definition, not the server's.

A tool can carry more than one of destructive, money and send. Both sides are compared on what the tracker leads with: the risky labels if any, otherwise write, otherwise read.
