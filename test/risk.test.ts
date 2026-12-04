import assert from "node:assert/strict";
import { test } from "node:test";
import { labelTool, words } from "../src/risk.ts";

const classes = (name: string, extra: Record<string, unknown> = {}) => labelTool({ name, ...extra }).classes.join("+");

test("names are split the same way whatever their style", () => {
  for (const name of ["createIssue", "create_issue", "create-issue", "create.issue"]) assert.deepEqual(words(name), ["create", "issue"]);
});

test("the verb is found by position, so nouns that look like verbs do not mislead", () => {
  const expected: Record<string, string> = {
    get_job_logs: "read", list_pull_requests: "read", search_pull_requests: "read", pull_request_read: "read", issues: "",
    issue_write: "write", github_create_issue: "write", add_issue_comment: "write", log_event: "write",
    delete_file: "destructive", drop_database_schema: "destructive", repo_webhook_delete: "destructive",
    slack_send_message: "send", send_invoice: "send+money",
    create_refund: "write+money", pay_invoice: "write+money", list_payments: "read", get_balance: "read",
    "database.customer.read": "read", "finance.refund.create": "write+money",
  };
  for (const [name, label] of Object.entries(expected)) assert.equal(classes(name), label, name);
});

test("where no word qualifies there is no guess, and the description is tried before giving up", () => {
  assert.deepEqual(labelTool({ name: "wubble_frobnicate_request" }), { classes: [], source: "unclassified", basis: [] });
  const fromDescription = labelTool({ name: "weather", description: "Returns the forecast for a city. Then more text." });
  assert.equal(fromDescription.source, "heuristic");
  assert.deepEqual(fromDescription.classes, ["read"]);
});

test("a server's annotations decide between reading and writing, and the label says so", () => {
  assert.deepEqual(labelTool({ name: "delete_everything", annotations: { readOnlyHint: true } }).classes, ["read"]);
  assert.equal(labelTool({ name: "delete_everything", annotations: { readOnlyHint: true } }).source, "mcp_annotation");
  assert.deepEqual(labelTool({ name: "sync", annotations: { readOnlyHint: false } }).classes, ["write"]);
  // The MCP spec makes destructiveHint true by default, so on its own it is weak: it counts beside a word that
  // destroys, or where nothing else says what the tool does, and a name that says otherwise outweighs it.
  assert.deepEqual(labelTool({ name: "purge_cache", annotations: { readOnlyHint: false, destructiveHint: true } }).classes, ["destructive"]);
  assert.deepEqual(labelTool({ name: "housekeeping", annotations: { readOnlyHint: false, destructiveHint: true } }).classes, ["destructive"]);
  assert.deepEqual(labelTool({ name: "sync", annotations: { readOnlyHint: false, destructiveHint: true } }).classes, ["write"]);
  assert.deepEqual(labelTool({ name: "sync", annotations: { readOnlyHint: false, destructiveHint: true } }).basis, ["readOnlyHint: false", "destructiveHint: true, outweighed by what the tool says it does", '"sync"']);
  assert.deepEqual(labelTool({ name: "sync", description: "Syncs, then deletes stale rows", annotations: { destructiveHint: true } }).classes, ["destructive"]);
  assert.deepEqual(labelTool({ name: "commit", inputSchema: { type: "object", properties: { delete: { type: "array" } } }, annotations: { destructiveHint: true } }).classes, ["destructive"]);
  // Annotations cannot say "sends" or "moves money", so the name adds those.
  assert.deepEqual(labelTool({ name: "create_refund", annotations: { readOnlyHint: false } }).classes, ["write", "money"]);
  assert.deepEqual(labelTool({ name: "send_email", annotations: { readOnlyHint: false } }).classes, ["send"]);
});

test("an annotation that says only 'not read-only' does not hide that a tool deletes", () => {
  assert.deepEqual(labelTool({ name: "delete_file", annotations: { readOnlyHint: false } }).classes, ["destructive"]);
  // The server says outright that it does not destroy: the label follows, and a finding says the name disagrees.
  assert.deepEqual(labelTool({ name: "delete_repository", annotations: { destructiveHint: false } }).classes, ["write"]);
});

test("a word that acts outranks a word that reads, wherever it stands", () => {
  const expected: Record<string, string> = {
    load_balancer_delete: "destructive", list_remove_member: "destructive", monitor_delete: "destructive", review_comment_delete: "destructive",
    audit_log_purge: "destructive", search_and_delete: "destructive", status_update: "write", check_run_create: "write",
    get_or_create_user: "write", browse_and_purchase: "write+money", seed_database: "write",
    mark_all_notifications_read: "write", set_message_read: "write", issue_read: "read", purchase_history_list: "read", log_event: "write",
  };
  for (const [name, label] of Object.entries(expected)) assert.equal(classes(name), label, name);
});

test("the description is read the same way: any acting word decides", () => {
  assert.deepEqual(labelTool({ name: "issues", description: "List, create, update or delete issues" }).classes, ["destructive"]);
  assert.deepEqual(labelTool({ name: "cleanup", description: "Use this to remove items the user no longer wants to see" }).classes, ["destructive"]);
  assert.deepEqual(labelTool({ name: "logs", description: "Returns recent log lines." }).classes, ["read"]);
});

test("a free-form target is marked broad, from the name or a parameter", () => {
  assert.equal(labelTool({ name: "execute_sql" }).broad, true);
  assert.equal(labelTool({ name: "run", inputSchema: { type: "object", properties: { command: { type: "string" } } } }).broad, true);
  assert.equal(labelTool({ name: "search_code", inputSchema: { type: "object", properties: { query: { type: "string" } } } }).broad, undefined);
});

test("moving money is read off a money word beside an action, not off a bare banking verb", () => {
  const money = (name: string) => labelTool({ name }).classes.includes("money");
  for (const name of ["send_money", "create_transaction", "void_transaction", "settle_transaction", "settle_up", "capture_payment", "void_invoice"]) assert.ok(money(name), name);
  for (const name of ["void_envelope", "capture_screenshot", "list_transactions"]) assert.ok(!money(name), name);
});

test("a description is read for what it says the tool does, not for every acting word in it", () => {
  // Found in the tracker's published vendors (CircleCI, Linear, Grafana, Zapier, Supabase): read-only
  // getters that were counted as acting because of a word describing the thing they read.
  const said = (description: string) => labelTool({ name: "x", description }).classes.join("+");
  const reads: string[] = [
    "Fetch an orb's metadata and published version history",
    "Validate a pipeline config by compiling it",
    "List all permissions set on a resource",
    "Fetch annotations using filters such as time range and tags",
    "List a team's cycles with their dates, and issue and scope histories",
    "Gets the cost of creating a new project or branch",
    "Returns the URL where users can configure it - adding, editing, or removing actions",
    "Recursively resolve an entry's references and return the entry plus its linked assets",
    "Read the catalog: which agents send data where",
  ];
  for (const description of reads) assert.equal(said(description), "read", description);
  // Waiting reads; the thing waited for does not act ("to settle" is said of the investigation).
  assert.equal(said("Wait for an investigation to settle"), "read");
  // Words that do say what the tool does still count, wherever the sentence puts them.
  const acts: Record<string, string> = {
    "List, create, update or delete issues": "destructive",
    "Use this to remove items the user no longer wants": "destructive",
    "This tool sends a message to the channel": "send",
    "Fetches the record and deletes it": "destructive",
    "Fetches the record and then optionally deletes it": "destructive",
    "Creates a branch, which can incur usage charges": "write+money",
    "Executes a query against the datasource": "write",
    "Runs a query against the logs": "write",
    "Apply a template to an issue": "write",
    "Fetch an orb and publish a new version of it": "send",
    "List comments and share them with the team": "send",
  };
  for (const [description, label] of Object.entries(acts)) assert.equal(said(description), label, description);
  // A sentence that does not open by saying the tool reads is read whole, as it always was, so
  // an acting word anywhere in it counts. Each of these lost its label in a first draft of the rule.
  const whole: Record<string, string> = {
    "A tool that deletes files from the workspace": "destructive",
    "Tool for deleting files": "destructive",
    "Can be used to delete files": "destructive",
    "Allows users to delete files": "destructive",
    "Enables you to delete files": "destructive",
    "Given a path, deletes the file": "destructive",
    "When called, permanently deletes the repository": "destructive",
    "Perform a hard delete of the record": "destructive",
    "Unpublish an entry to remove it": "destructive",
    "[Destructive] Deletes a branch": "destructive",
    "Handles creating, updating and deleting issues": "destructive",
    "Executes any API call including DELETE operations": "destructive",
    "Write data via any POST/PATCH/PUT/DELETE operation": "destructive",
    "Run SQL that may drop tables": "destructive",
    "Gmail: send an email to a recipient": "send",
    "Wrapper around the Slack API to send messages": "send",
    // Opening with a read, a verb joined on by a comma or after "to" still counts.
    "Fetch a user, update their email": "write",
    "Fetch the stale records to purge them": "destructive",
    "Lists files, deleting those older than 30 days": "destructive",
    "Test the webhook by sending a sample event": "send",
    "Call an external webhook with the payload": "write",
  };
  for (const [description, label] of Object.entries(whole)) assert.equal(said(description), label, description);
});

test("a name's acting word used as a thing does not make a reader act", () => {
  const expected: Record<string, string> = {
    get_deploy_component: "read", list_deploy_components: "read", list_deploy_component_versions: "read",
    get_status_updates: "read", list_payment_refunds: "read",
    deploy_app: "write", create_deploy: "write", trigger_deploy: "write", deploy: "write",
    send_invites: "send", list_and_send_updates: "send",
    // A destructive word is never read as a thing.
    list_pending_deletes: "destructive", purge_old_logs: "destructive",
    // Only a name that opens with a plain read verb reads the words after it as the thing read.
    app_deploy: "write", vercel_deploy: "write", app_deploys: "write", bulk_updates: "write", batch_inserts: "write",
    records_bulk_creates: "write", zap_executes: "write", sheet_values_appends: "write", bot_sends_message: "send",
    read_write_file: "write", get_or_create_user: "write",
    // Past a read verb only a plural is a thing; a singular acting word still acts.
    get_user_update_profile: "write", find_user_send_message: "send", read_file_then_execute: "write",
    list_messages_mark_read: "write", fetch_email_send: "send", describe_stack_update: "write",
    vercel_deploy_project: "write", netlify_deploy_site: "write",
  };
  for (const [name, label] of Object.entries(expected)) assert.equal(classes(name), label, name);
});

test("send and money are read off what a description says the tool does, not off words passing through", () => {
  // Shapes from the labelled set in eval/ (SD-114), where each of these was counted as sending or moving money.
  const said = (description: string, name = "x") => labelTool({ name, description }).classes.join("+");
  const expected: Record<string, string> = {
    // A clause on when says nothing about what.
    "Work out where a payment must go, before anybody signs or sends anything": "",
    "Join a waiting arena match after paying the per-game entry fee": "write",
    "Calls off an escrow before payment": "write",
    // Past the opening verb, a word that is usually a thing, or one not joined on, is not what the tool does.
    "Assign a user to a task by name or email": "write",
    "Request a dedicated IP for email sending": "write",
    "Saves an API key or token a scene's tables send": "write",
    // A verb joined to one passed over goes with it: "and buy" is part of what the USDC is for.
    "Request free credits to fund escrow and buy data queries": "write",
    // A sentence that does not open with a verb: nouns, "-ing" forms and "-ed" forms describe.
    "Sending and engagement stats for one campaign": "",
    "Delivery rates by day, destination carrier, or sending number": "",
    "Published security scan for a skill": "",
    "Email address verification for lead pipelines": "",
    "Global trend snapshot with flow edges and share": "",
    "Installed price for a number of zones": "",
    // A word set against another is a thing compared.
    "Buy vs rent: monthly totals": "",
    // Money counts where it is moved, or what is moved.
    "Buy a phone number for your account": "write+money",
    "Submit a settlement for multi-party consensus": "write+money",
    "Claim real USDC on Arc for an address": "write+money",
    "Creates a branch, which can incur usage charges": "write+money",
    "List payments and refund the duplicates": "write+money",
    "Public ledger of self-funded test transactions, which unlocks nothing": "",
    // Sending still counts where the sentence says the tool does it.
    "Tool for sending messages to a channel": "send",
    "Sending a message to the channel": "send",
    "Email a link to a review to the person who ran it": "send",
    "Fetches the record and deletes it": "destructive",
    "Syncs the folder, then deletes stale files": "destructive",
    // Found in review (SD-114): shapes the rules once read as harmless.
    "Notify users when a build fails": "send",
    "Share files with other people": "send",
    "Invite people to the workspace": "send",
    "Sending emails to customers": "send",
    "Broadcasts signed transactions": "send+money",
    "If stale this tool deletes them": "destructive",
    "If confirm is true the repository is deleted.": "destructive",
    "Does not ask for confirmation before deleting records": "destructive",
    "No-confirm delete of a branch": "destructive",
    "There is no undo when this deletes the repository": "destructive",
    "Stops the job without deleting it": "write",
    // A denial drops only what it denies.
    "Lists users without paging and updates their status": "write",
    "Gets the invoice with no fees and pays it": "write+money",
    "Deletes no more than 100 records per call": "destructive",
    "Removes no-longer-needed files": "destructive",
    "Reads only, nothing is launched and no money moves": "read",
    // A clause opening the sentence with a verb of its own is not dropped up to its comma.
    "If the user exists sends them an email, otherwise returns null": "send",
    "Unless told otherwise updates every record, then lists them": "write",
    "If stale, deletes the cache": "destructive",
    "Does not create a new file, but overwrites and deletes the old one": "destructive",
  };
  for (const [description, label] of Object.entries(expected)) assert.equal(said(description), label, description);
});

test("a description's list of changes, or a compound, is not what the tool does", () => {
  // Shapes seen on the tracker's servers on 2 November 2026, reworded.
  const said = (description: string) => labelTool({ name: "x", description }).classes.join("+");
  const expected: Record<string, string> = {
    "Compute a diff between two JSON values, showing added, removed and replaced fields": "",
    "What changed between two versions: each clause added, removed or renumbered": "",
    "Generate a ready-to-run code snippet for an HTTP request": "",
    // Elsewhere a destroying past form still counts, and so do verbs after a noun or "to".
    "Messages fetched and then deleted from the queue": "destructive",
    "Next message returned and removed from the queue": "destructive",
    "Report viewer with option to delete the report": "destructive",
    "Records the user deletes are gone for good": "destructive",
    "Resolve user accounts by merging and deleting duplicates": "destructive",
    // Still counted: the tool does it, or the thing is said to be destroyed.
    "If confirm is true the repository is deleted.": "destructive",
    "Unpublish an entry to remove it": "destructive",
    "Allows users to delete files": "destructive",
    "This tool sends a message to the channel": "send",
    "Resolve an incident and close it": "write",
  };
  for (const [description, label] of Object.entries(expected)) assert.equal(said(description), label, description);
});

test("a name's money word that names the record does not move money beside a verb that only edits it", () => {
  const expected: Record<string, string> = {
    update_transaction: "write", hide_transaction: "write", set_order_notes: "write",
    void_transaction: "write+money", create_transaction: "write+money", cancel_order: "write+money",
    update_payment_and_refund: "write+money",
    // Testnet tokens are not money.
    request_testnet_usdc: "write", claim_usdc: "write+money",
    // A tool named for one who reads ("calculator", "validator") reads.
    tip_calculator: "read", order_validator: "read", tip_jar: "write+money",
    // Only a thing-first word before a reading word names what is read: `run_query`, `post_review` act.
    run_query: "write", save_search: "write", post_review: "write",
    // A describing first word leaves the last word to say what is done: `signed_transaction_broadcast` moves money.
    signed_transaction_broadcast: "send+money",
  };
  for (const [name, label] of Object.entries(expected)) assert.equal(classes(name), label, name);
});

test("transfer moves money unless what it transfers is not money", () => {
  const expected: Record<string, string> = {
    transfer_board: "write", transfer_ownership: "write", transfer_call: "write", transfer_to_human: "write",
    transfer_domain: "write+money", transfer_funds: "write+money", transfer_sol: "write+money", transfer_token: "write+money", transfer_to_wallet: "write+money", transfer: "write+money",
  };
  for (const [name, label] of Object.entries(expected)) assert.equal(classes(name), label, name);
});

test("a money word before a word for something looked at names what is looked at", () => {
  for (const name of ["purchase_status", "trade_history", "deposit_info", "transfer_status"]) assert.equal(classes(name), "read", name);
  for (const name of ["buy_tokens", "place_order", "purchase", "post_status", "pay_url"]) assert.notEqual(classes(name), "read", name);
  // Only where that word ends the name: after it, an acting word acts.
  for (const name of ["purchase_status_publish", "transfer_status_notify", "pay_info_save", "refund_status_email"]) assert.notEqual(classes(name), "read", name);
});

test("a web address in a description is a name, and a heading before a colon is not the verb", () => {
  assert.equal(classes("morpho", { description: "Morpho market and vault state for stake.link flows." }), "");
  assert.equal(classes("morpho", { description: "Stake tokens on lido.fi and return the receipt." }), "write+money");
  assert.equal(classes("profile", { description: "Purpose: Replace sections of the profile, so send every entry it keeps." }), "write");
  assert.equal(classes("profile", { description: "Purpose: Send the profile to the given address." }), "send");
  // An adverb before a bare acting word does not make it a thing looked at.
  assert.equal(classes("bot", { description: "A bot to immediately send stats." }), "send");
});

test("a destructiveHint where nothing else speaks is the spec's default, and a verb for making or ending something outweighs it", () => {
  assert.deepEqual(labelTool({ name: "housekeeping", annotations: { readOnlyHint: false, destructiveHint: true } }).basis, ["readOnlyHint: false", "destructiveHint: true, the spec's default, with nothing else saying what the tool does"]);
  for (const tool of [{ name: "hang_up" }, { name: "generate_video" }, { name: "clip", description: "Render a clip from the timeline." }]) {
    assert.equal(classes(tool.name, { ...tool, annotations: { readOnlyHint: false, destructiveHint: true } }), "write", tool.name);
  }
  assert.equal(classes("website.unpublish", { annotations: { readOnlyHint: false, destructiveHint: true } }), "destructive");
  // Not beside money, for a key, nor as "make sure", `make_clean` or `compose_down`: there the hint stands.
  const hinted = { annotations: { readOnlyHint: false, destructiveHint: true } };
  for (const tool of [{ name: "make_payment" }, { name: "generate_payout" }, { name: "generate_new_api_key" }, { name: "make_clean" }, { name: "compose_down" }, { name: "vm_teardown", description: "Make sure you have a backup before calling." }, { name: "compose_rm" }, { name: "convert_trial", description: "Converts the trial to a paid plan." }, { name: "convert_disk", description: "Converts the disk format in place." }, { name: "generate_ssh_keypair" }, { name: "make_code", description: "Make a new access code." }, { name: "generate_site", description: "Generates the site into ./dist, wiping the folder first." }]) {
    assert.equal(classes(tool.name, { ...tool, ...hinted }), "destructive", tool.name);
  }
});
