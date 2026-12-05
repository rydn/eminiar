# Tools reference

[← Docs index](README.md)

eminiar adds 25 MCP tools, plus `em_adjudicate` while the opt-in adjudicator is on and `em_edit`
while `edit.enabled` is. In Claude
Code their full names are `mcp__plugin_eminiar_eminiar__em_*`. This page uses the short names.

You do not normally call these tools yourself. Claude calls them, and the hooks remind Claude to
use them. This page helps you understand what Claude does and what to ask for.

**Contents:** [Run code](#run-code) · [Search and fetch](#search-and-fetch) ·
[Memory](#memory) · [Documentation](#documentation) · [Code graph](#code-graph) ·
[History](#history) · [Agent swarms](#agent-swarms) · [Adjudicator](#adjudicator) · [Edit](#edit-opt-in) ·
[Housekeeping](#housekeeping) · [Slash commands](#slash-commands)

Every tool carries MCP behaviour annotations (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`) so clients can decide what to confirm. Search, recall, symbols,
architecture and the other graph and history readers are read-only. A tool with both read and
write actions counts as not read-only. A tool is marked destructive when any of its actions
deletes, removes, replaces, purges, syncs or forces: `em_purge`, the code runners (`em_execute`,
`em_batch_execute`, `em_execute_file`), `em_memory`, `em_swarm`, `em_docs` and `em_remember`.

## Run code

Use these instead of `Bash` or `Read` when the output can be large.

| Tool | Parameters | Use for |
|---|---|---|
| `em_execute` | `language`, `code`, `intent`, `queries`, `timeout_ms`, `max_tokens` | git log/diff, test runs, dependency trees, logs, API calls |
| `em_batch_execute` | `commands[{label, command, language}]`, `queries`, `intent`, `concurrency`, `timeout_ms`, `max_tokens` | Several commands in parallel, with questions answered in one round trip |
| `em_execute_file` | `path`, `code`, `language` (default `shell`), `intent`, `timeout_ms`, `max_tokens` | Processing a large file. Your code gets the path in `$EM_FILE` and only what it prints returns |

Each run is a child process in the project root with a stripped environment, not an isolated
sandbox: it can read and write your files and reach the network. Shell code is checked against
your Claude Code `Bash` deny and ask rules. Code in other languages is not checked; turn those
languages off with `sandbox.disabledLanguages` when your Bash rules must hold. See
[How it works › Sandbox](how-it-works.md#sandbox).

**What comes back.** stdout, then stderr after a `--- stderr ---` line, so test runners that report
on stderr (Jest) are searched too. The two are indexed as separate documents, and the 5 KB rule
below counts them together. Progress frames that a carriage return overwrote are dropped. The
header (the first line, or each `## label` line of `em_batch_execute`) gives the exit code, the
stdout size and, when there is any, the size of the stderr that comes back.

**How `intent` works.** Output under 5 KB returns in full. Larger output is indexed and only the
sections that match `intent` come back, with a list of searchable terms. Use `em_search` to dig
further. `em_batch_execute` follows the same 5 KB rule per output when it has no `queries` or
`intent` (within `max_tokens` overall); with them only outputs under 1 KB are inlined and the query
hits carry the rest. Every output is indexed, and an elided one names its document id so
`em_search {document_ids: [N]}` fetches it.

```text
em_execute {language: "shell", code: "npm test", intent: "failing tests and their errors"}
```

## Search and fetch

| Tool | Parameters | Use for |
|---|---|---|
| `em_search` | `queries`, `source`, `content_type`, `sort`, `mode`, `since`, `limit` | Anything indexed: command output, files, pages, docs, memories, git messages, sessions |
| `em_find` | `queries[{type, pattern, path, glob, output, context, limit, case_sensitive, sort}]`, `max_tokens` | Search the live working tree, up to 20 queries in one call: file names by glob or fuzzy letters, text or regex in file contents, read-only git |
| `em_fetch_and_index` | `url` or `urls`, `queries`, `ttl_hours`, `force` | Fetch web pages, index them, return only the relevant sections. Cached for 24 hours |
| `em_index` | `path` or `content`, `title`, `source`, `content_type`, `recursive`, `glob` | Add files, a directory or pasted text to the index. Files a `Read` deny or `ask` rule matches are refused or skipped |

`em_find` answers from the files on disk, not the index, so it sees unsaved-to-index edits and
untracked files, and it honours `.gitignore` (outside a git repository it skips `node_modules`,
`dist` and similar). Query types:

| `type` | Matches | Notes |
|---|---|---|
| `glob` | file paths | `*.ts` matches that name anywhere, `src/**/*.test.ts` is anchored, `a\|b` means `{a,b}`; `sort: "mtime"` lists newest first |
| `fuzzy` | file paths | The typed letters must appear in order; file-name and word-start matches rank first |
| `text` | file contents | A literal, one line at a time; smart-case unless `case_sensitive` is set |
| `regex` | file contents | A JavaScript regular expression, one line at a time. It runs in a child process that is killed if the pattern backtracks without end |
| `git` | the repository | `status`, `ls-files`, `diff` with `--stat`, `--name-only`, `--name-status`, `--numstat`, `--shortstat` or `--summary`, and `rev-parse`. Other subcommands and flags, quotes, pipes and `..` paths are refused. History stays with `em_history` |

`output` for `text` and `regex` is `content` (matching lines, with `context` lines around them),
`files` or `count`. Start with `files` or `count`, then narrow with `path` or `glob`. One `max_tokens`
budget is shared by all queries; a long answer is cut with a count of the lines left out. Files a
`Read` deny or `ask` rule matches are left out of every answer, and symlinks, binary files and files
over 1 MB are not searched.

`em_search` options:

| Option | Values |
|---|---|
| `mode` | `hybrid` (default), `lexical`, `semantic`, `regex` (grep with context) |
| `sort` | `relevance` (default), `timeline` (use after a resume) |
| `source` | For example `memory`, `git`, `docs:*`, `docs:stripe`, a sandbox label |
| `content_type` | `code`, `prose`, `json` |

## Memory

| Tool | Parameters | Use for |
|---|---|---|
| `em_remember` | `content`, `kind`, `name`, `replace`, `status`, `supersedes`, `tags`, `related_files`, `related_nodes` | Save a decision, constraint, fact or fix. `replace: true` overwrites a memory with the same name |
| `em_recall` | `query`, `kind`, `topic`, `limit`, `include_session_history` | Find past decisions, constraints, errors and fixes |
| `em_memory` | `action`: `list`, `read`, `edit`, `rename`, `delete`, `status`; `name`, `topic`, `kind`, `status`, `find`, `replace`, `regex`, `new_name`, `confirm`, `limit`, `max_tokens` | Manage the memory files |

Memory kinds: `decision`, `constraint`, `fact`, `preference`, `todo`, `note`, `onboarding`.
Decision statuses: `proposed`, `accepted` (default), `superseded`, `deprecated`.

See [Memory and recall](memory-and-recall.md).

## Documentation

| Tool | Parameters | Use for |
|---|---|---|
| `em_docs` | `action`: `discover`, `add`, `sync`, `lookup`, `list`, `remove`, `resolve` | The documentation knowledge base. Ask it before `WebFetch` or `WebSearch` |

```text
em_docs {action: "discover"}                      # what docs could be indexed
em_docs {action: "add", pick: "recommended"}      # index the recommended set
em_docs {action: "lookup", query: "rate limits"}  # answer from the index
```

See [Documentation knowledge base](documentation-kb.md).

## Code graph

| Tool | Parameters | Use for |
|---|---|---|
| `em_architecture` | `aspects`, `max_tokens` | The project map: languages, folders, entry points, routes, hotspots, clusters, cycles, decisions |
| `em_symbols` | `mode`: `overview`, `find`, `references`; `file`, `files` (overview, up to 40), `name_path`, `substring`, `depth`, `include_body`, `kind`, `limit`, `max_tokens` | Navigate code by symbol instead of reading whole files |
| `em_graph_impact` | `node`, `mode`, `to`, `depth`, `edge_kinds`, `include_git`, `limit` | What breaks if a file or symbol changes, and why |
| `em_graph_changes` | `ref`, `limit` | The symbols a diff touches, their exposure, and the files it can reach |
| `em_graph_query` | `query`, `kind`, `path`, `preset`, `hotspot_kind`, `pattern`, `limit` | Find nodes, run a preset, or walk typed edges |
| `em_graph_add` | `nodes`, `edges` | Add curated concepts and links to the graph |
| `em_index_status` | — | Is the graph fresh? Which files were skipped and why? |

`em_graph_impact` modes: `impact` (default), `dependents`, `dependencies`, `neighbors`, `path`.

`em_graph_query` presets:

| Preset | Answers |
|---|---|
| `hotspots` | Where is change risky? (fan-in, recent churn and complexity) |
| `routes` | Which HTTP routes exist, and which functions handle them? |
| `dead_code` | Which symbols does nothing use? |
| `cycles` | Which imports form a cycle? |
| `clusters` | Which modules belong together? |
| `coupled` | Which files change together in git? |
| `orphans` | Which files does nothing import? |
| `stats` | Node and edge counts |

See [Knowledge graph and history](knowledge-graph.md).

## History

| Tool | Parameters | Use for |
|---|---|---|
| `em_history` | `action`, `path`, `paths`, `sha`, `name`, `name_path`, `query`, `kinds`, `author`, `since`, `until`, `risky`, `limit`, `refresh` | The classified git history |

| Action | Answers |
|---|---|
| `overview` | Orientation: the shape of the history and its branches |
| `file` | A file's fixes, what broke after past changes, and who knows it. Use before you edit it |
| `risk` | The risk of the files in the working tree, or of given `paths`. Use before you commit |
| `commit` | One change |
| `branch` | A branch against the base: ahead, behind, merge state |
| `symbol` | The line history of one function |
| `timeline`, `search` | When and why something happened |

## Agent swarms

| Tool | Parameters | Use for |
|---|---|---|
| `em_swarm` | `action`, `swarm`, `goal`, `run`, `tasks`, `task`, `status`, `result`, `key`, `value`, `summary`, `remember`, `agent`, `role`, `force` | Coordinate an opt-in agent swarm: runs, a task board, workers and a shared blackboard |

| Action | Who | Does |
|---|---|---|
| `list` | anyone | Swarms, roles, agent file state, active runs |
| `start` | coordinator | Opens a run of `swarm` for `goal` and returns the coordinator brief |
| `plan` | coordinator, workers | Adds `tasks: [{key, title, detail, role, deps, files}]`; any other key is an error |
| `claim` | workers, coordinator | Claims `task` (or the next eligible one) and returns its brief |
| `update` | the task's holder, coordinator | Sets a task to `done`, `failed`, `blocked`, or `pending` to reopen |
| `post` | coordinator, workers, other subagents | Writes a note to the run's shared blackboard |
| `read` | anyone | One note by `key`, or every key followed by the values |
| `status` | anyone | The next step, tasks by status, workers, blackboard keys, recent events |
| `finish` | coordinator | Closes the run and its running workers; `remember: true` writes the outcome as a memory |
| `release` | coordinator | Frees stuck workers (`agent` id or prefix, every worker of a `role`, or with neither every worker quiet for 15 minutes); their tasks go back to pending |
| `sync` | coordinator | Regenerates `.claude/agents/swarm-*.md` from `.eminiar/swarm.yaml`; `force: true` overwrites generated files edited by hand |

Without `.eminiar/swarm.yaml` the tool only explains how to opt in. Calls without `run` go to
the one active run of this session (a worker's: its own run; `claim`/`update` with `task`: that
task's run); when several are active the tool lists them and asks for `run`. The `caller_*`
fields are a signed stamp that eminiar's PreToolUse hook adds to tell the coordinator from
workers; Claude leaves them empty, and a call without a valid stamp can only `list`, `status`
and `read` (settings installed by an eminiar older than 0.12 need `eminiar upgrade`). Subagents
that are not swarm workers can only `list`, `status`, `read` and `post`. See
[Agent swarms](swarms.md).

With the adjudicator on and `adjudicator.surfaces.plan` set, `plan` also appends a suggested
agent, model and effort for each new task. See [Adjudicator](adjudicator.md#swarm-plans).

## Adjudicator

| Tool | Parameters | Use for |
|---|---|---|
| `em_adjudicate` | `action`, `text`, `tasks`, `id`, `outcome`, `note`, `since` | Score how complex a request or task is, and which tool, Claude model size and swarm role fit it |

The tool is registered only while `adjudicator.enabled` is on; after `eminiar adjudicator enable`
run `/mcp reconnect`. See [Adjudicator](adjudicator.md).

| Action | Parameters | Does |
|---|---|---|
| `score` | `text` (≤ 8000 chars) or `tasks: [{key (≤ 40), title (≤ 400), detail? (≤ 4000), role? (≤ 60)}]` (≤ 20) | One line per item: complexity, tier and effort, tool, role, confidence, the top reasons, the source and latency, and a decision id. Uses the provider within `timeouts.planMs`. Refused while the adjudicator is off |
| `explain` | `id` | One stored decision in full: the input head, the tier, role and tool tables with reasons, the complexity terms, blend weights and bias, the features, provider status, latency, tokens and cost, and the outcome with actual model and savings |
| `stats` | `since` (ISO date or `7d`, `12h`) | Decisions by surface and source, provider status, latency, follow / apply / respect rates, outcomes, spend, realised and net savings, and potential savings |
| `feedback` | `id`, `outcome`: `good`, `too_small` or `too_big`, `note?` (≤ 4000; stored redacted and cut to 500) | Closes the decision with that outcome and updates the learned bias. Refused while the adjudicator is off |

```text
em_adjudicate {action: "score", text: "rename parseDate in src/utils/date.ts"}
em_adjudicate {action: "feedback", id: 42, outcome: "too_small", note: "needed opus"}
```

## Edit (opt-in)

| Tool | Parameters | Use for |
|---|---|---|
| `em_edit` | `edits[{path, hunks[{target, replacement, replace_all, start_line, end_line}] \| create, overwrite}]`, `verify`, `verify_timeout_ms`, `best_effort`, `dry_run`, `diff`, `max_tokens` | Change several files in one call, all or nothing, and run a check right after |

`em_edit` is off by default and is not even listed to Claude until `edit.enabled` is `true` (see
[Configuration](configuration.md#edit)). It writes files through an MCP tool instead of Claude
Code's own `Edit`, so read this before turning it on.

**What it does.** Each file takes `hunks` (replace this exact text with that) or `create` (a new
file's whole content). Every hunk is located in the file's *original* text, so hunks never depend
on each other, and none may overlap. Everything is checked before anything is written. A target that
is missing is reported with the closest line, or with the whitespace difference (tabs shown as `→`);
a target that occurs more than once is reported with its line numbers; add context, pass
`start_line` / `end_line`, or set `replace_all`. If any file fails, **nothing is written**, unless
`best_effort` is set, which writes the valid files and lists the rest. Files are written next to
their target and renamed into place, a failure part-way puts the earlier files back and removes what
the call created, and a file that changed on disk since it was read stops the call. CRLF line
endings, a BOM and file permissions are kept. `dry_run` plans without writing; `diff` returns the
changed lines with two lines of context.

**`verify`** runs a shell command after the files are written, such as `npm run typecheck`. It goes
through the same Bash deny and ask rules as `em_execute`. If it fails or is refused the files stay
written and the answer says so in capitals: it reports, it does not undo.

**What it will not touch.**

| Refused | Why |
|---|---|
| A path outside the project, including through a symlink | Writes stay in the project |
| `.git/` anywhere, `.eminiar/`, `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks/` | These decide what an agent may do; an edit must not loosen its own limits. Native `Edit` can change them, `em_edit` cannot |
| A file an `Edit`, `Write` or `Read` deny or ask rule matches | Your permission rules apply. `ask` counts as deny because there is nobody to ask |
| Binary files, files that are not UTF-8, files over 5 MB | A text edit would corrupt them |
| The same path twice in one call, more than `edit.maxFiles` files | Put a file's hunks in one entry |

**What it does not replace.** Claude Code asks before it runs an MCP tool unless you allow it, so
the first `em_edit` call prompts like any other tool; allow `mcp__plugin_eminiar_eminiar__em_edit`
only where you would allow `Edit`. Native `Edit` shows its diff in the interface and requires the
file to have been read first; `em_edit` does neither, which is why it returns its own `diff`. It
does not integrate with the adjudicator. Edited TypeScript, JavaScript, Python, Go and PHP files
are queued for re-parsing into the code graph, as native edits are.

## Housekeeping

| Tool | Use for |
|---|---|
| `em_stats` | Estimated tokens kept out of context (4 characters per token, shown with `≈`), by `session`, `project` or `lifetime`, ending with today's and the session's cost. Savings are split by kind: measured savings are output that `em_execute`, `em_execute_file`, `em_batch_execute` and `em_fetch_and_index` produced and kept out of context; counterfactual savings are what a native `Read`, `Grep` or `git` call might have returned for a search, docs, graph, symbol or history answer (every file a graph answer touches, every whole chunk a search hit), so they can overstate. Session and project totals net each tool per session; the lifetime total nets each tool once, so it can differ slightly from the project total |
| `em_usage` | Tokens, cache, cost and insights per model call from the local transcripts. `view`: `summary`, `daily`, `weekly`, `monthly`, `models`, `sessions`, `blocks`, `turns`, `tools`, `insights`, `savings`, `compare`; `scope`: `project` or `session`; `since`: `30d` or an ISO date; `split` and `window` (for `compare`); `json`. See [Usage insights](usage.md) |
| `em_doctor` | Installation health |
| `em_reindex` | Rebuild part of the index: `code`, `git`, `metrics`, `docs`, `memories`, `embeddings` or `all`. Incremental unless `full: true` |
| `em_purge` | Permanently delete project data: `index`, `sessions` (events and the session history `em_recall` searches, snapshots, stats), `graph`, `memories` (the database mirror only), `usage` (API calls, tool uses, context events, transcript offsets, statusline snapshots), `adjudicator` (decisions, verdict cache, provider breaker state, learned bias, captured Jev requests) or `all`. Needs `confirm: true` |

## Slash commands

With the plugin install (the default) Claude Code namespaces these skills, so `/em-onboard` is
typed `/eminiar:em-onboard`. A `--method settings` install copies them to the user `skills/`
folder, where they keep the short names below.

| Command | What it does |
|---|---|
| `/em-onboard` | Writes the onboarding memories and builds the docs knowledge base |
| `/em-docs` | Discover, add, sync and look up documentation |
| `/em-graph` | Architecture, impact, hotspots, routes, dead code, cycles, what a diff touches |
| `/em-history` | What changed, why, and which changes later needed fixing |
| `/em-search` | Search everything indexed |
| `/em-index` | Index files, a directory or pasted content |
| `/em-stats` | Context savings and index size |
| `/em-usage` | Tokens, cache, cost, billing blocks, insights and savings |
| `/em-swarm <swarm> <goal>` | Coordinate a run of an agent swarm: plan, spawn workers, review, finish |
| `/em-doctor` | Diagnose the installation |
| `/em-purge` | Delete project data |
