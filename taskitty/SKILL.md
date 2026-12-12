---
name: taskitty
description: Use the Taskitty MCP server to inspect and update local Taskitty boards and tasks. Fall back to the bundled CLI only when MCP is unavailable.
---

# Taskitty

## Starting a new project (no `taskitty.json` yet)

Every project gets its **own** Taskitty workspace. When you start a new project (a new repository or app folder)
and its root has no `taskitty.json`, set it up **before anything else**, so the session's work is tracked there and
never in another project's workspace:

1. **One call:** `taskitty_create_workspace` with `name` (the project's name) and `projectDirectory` (the project's
   absolute root folder). It
   - creates and registers the project's workspace database (`%APPDATA%\taskitty\<Name>.sqlite`),
   - creates the **"General"** board with the app's default lists (Done, Under Review, Doing, High/Normal/Low
     Priority, Ideas + Nice to have, On Hold, Cancelled) with Done/Doing/On Hold workflow routing, and the
     default tags (types such as Feature/Bug, areas such as UI/Networking, size tags with duration bands),
     exactly like the desktop's "Import default lists" + "Import default tags",
   - writes the project's `taskitty.json` linking to the new database.

   It returns the `databasePath` and every new board, list and tag id; use those, never guess one. It refuses up
   front if the folder already has a `taskitty.json` (then use that one instead).
2. Then the usual start: `taskitty_agent_context` and `taskitty_start_work` with that `databasePath`.

Partly set up already? A registered workspace without a board gets its "General" board with
`taskitty_create_board` (`template` default). A workspace that isn't linked to its project folder yet gets its
`taskitty.json` with `taskitty_project_config` (`directory` + `workspace`; an existing file is only replaced with
`replace: true`). An umbrella folder whose sub-projects each have a `taskitty.json` is not a new project (see
Workspace selection). CLI fallback: `create-workspace "Name"`, `create-board "General" --template default
--workspace <path>`, `project-config <folder> --workspace <path>`.

## Read first: agent context (SOUL, USER, project)

At the start of every session in a project with a `taskitty.json`, before anything else, call
`taskitty_agent_context` with that config's `databasePath` and follow the result for the whole session:

- **SOUL.md**: how you behave and sound, your working principles (all projects).
- **USER.md**: who the user is, their projects, stack and how they want answers (all projects).
- **Project system prompt**: extra rules for this one workspace.

On conflicts the project prompt wins, then USER.md, then SOUL.md. The user writes these in the desktop app
(first-start interview, or the rail's Agent context button). Without MCP, run the CLI `agent-context`, or read
`%APPDATA%\taskitty\agent-context\SOUL.md` and `USER.md` directly (the project prompt lives in the workspace
database). When the user asks you to change or remember something in them, use
`taskitty_update_agent_context` (`target` user, soul or project; `mode` replace sends the whole rewritten document,
append adds one note under `## Notes`). CLI: `agent-context-update <user|soul|project> (--file F | --text T) [--append]`.
Never write secrets into these files.

## The rule

In any project with a `taskitty.json`, every request that changes files gets a task, in real time:

0. **Before creating any task, look for it first.** Call `taskitty_find_tasks` with a few keywords of the request. It searches every list of the board (Doing, the priority lists, Under Review, Ideas, On Hold, Done, Cancelled). If a match is the same work, use that task: `taskitty_start_work` with its `taskId`, or a comment on it; if it's done but came back, reopen it or link the new task to it (`follow_up`). Create a new task only when nothing on the board covers it. This goes for `taskitty_start_work` with a title, `taskitty_capture` and `taskitty_create_task` alike, so the board never holds the same work twice.
1. **Before the first edit:** `taskitty_start_work` (the task found in step 0, or a new one).
2. **A new request arrives mid-task:** `taskitty_capture`, straight away (after the same quick look).
   Housekeeping prompts are not requests for the board. Examples: merging, pushing, committing or deploying work that is already tracked ("merge X when done", "deploy when done", "push and deploy"), rerunning tests, and questions. They get no task, no capture and no comment repeating the instruction. Just do them. The result goes on the board only as part of the tracked work it ships (for example "deployed to dev in abc123" in that task's finish comment).
3. **When it's verified:** `taskitty_finish_work`, saying what was tested and what wasn't. Never log work in a batch afterwards. A real human decision goes to **Under Review** instead.
4. **At the end of the session:** only tasks someone is really working on stay in **Doing**. Every task you leave there that you can't finish and that needs no human decision goes back to the backlog: its priority list (High/Normal/Low Priority) or the board's Backlog list (`taskitty_move_task`, then `taskitty_set_task_state` `not_doing`), with a comment saying where it stands. That way nothing gets forgotten in Doing.

If these tools are deferred, load them with ToolSearch. The `taskitty-guard` hooks in `~/.claude/settings.json` enforce this: a turn that changes files without touching the board is sent back once.

## Combined default workflow

Use the **skill and MCP together**, with distinct responsibilities:

- The **skill** establishes the target project, reads its `taskitty.json` and
  memory-bank export, chooses and tracks the work item, and applies the
  lifecycle and truthful-verification rules below.
- The **MCP** is the only interface for reading or changing Taskitty data. It
  performs the typed, registered-workspace operations; it is not a substitute
  for project selection, session context, or implementation judgment.

Default sequence: find the target project's `taskitty.json`; read the current
board export; use MCP with that config's `databasePath` on every
workspace-scoped call; inspect the board/task (including its links: blockers and parent); transition an implementation
task to `doing`; implement and verify; add a factual progress comment and
reflection; then either mark it `done` or use **Under Review** for a genuine
human decision. At session end, move anything unfinished you leave in Doing back
to its priority list (or Backlog). Do not use the CLI merely because it is more convenient: it is
only the MCP-unavailable fallback.

## Skill location

For users who have it installed, `%USERPROFILE%\.agents\skills\taskitty` is the source of truth. Run its helpers and read its references from that global folder so host-relative and repository-relative skill paths cannot be confused. The checked-in `.agents\skills\taskitty` copy is a compatibility mirror for this repository; use it only when the global skill is unavailable, and keep both copies synchronized when this skill changes.

## Project context

An absolute helper path does not change the process working directory. Invoke the global helper while the shell is at the target project root: it reads that directory's `taskitty.json` and resolves relative payload, attachment, and export paths there. To target another project, change location explicitly (for example, `Push-Location C:\Path\To\Project` before the command and `Pop-Location` afterward); `--workspace` selects a database but does not change where relative files are read.

Use the configured `taskitty` MCP server for all Taskitty reads and writes. It
exposes safe, typed operations through the bundled CLI; it does not expose the
local API token or arbitrary shell commands. Workspace and workspace-group
management (list/create) is included, so registry changes never need raw HTTP
either.

## Workspace selection (always explicit)

The user can change the globally active workspace at any time from the Taskitty
GUI, so an implicit workspace can silently hit the wrong database. Read the
target project's `taskitty.json`, then pass its `databasePath` as `workspace`
on **every workspace-scoped MCP call** (boards, board/task/list reads, task
creates/updates/state/tags/comments/reflections/moves, exports, and reports).
The MCP intentionally requires this field; do not rely on its host process
directory, a `TASKITTY_WORKSPACE` environment variable, or Taskitty's active
workspace. Only registry-level workspace/group operations and `taskitty_health`
have no workspace.

If the current checkout has no `taskitty.json`, it is an umbrella or unrelated
directory, or a new project, not an implicit target. Find the intended
child/project config, set a new project up (see "Starting a new project"), or
ask which registered project should be targeted before any workspace-scoped
MCP call. A CLI fallback may auto-select a config from its current directory,
but still pass `--workspace` explicitly whenever practical.

Inspect the board and affected task before changing it. Keep title, description, tags, members, milestones, start date, and due date current. Add progress as comments. A comment posted twice or on the wrong task comes off with `taskitty_delete_comment` (CLI `delete_comment <comment_id>`): take the id from `taskitty_get_task`, check it is the one you mean, and delete someone else's comment only when the user asks. Before marking work done, save a structured reflection with accurate findings; non-empty reflection todos create follow-up tasks and leave a reference to the initial task with #tk:task:<id>. Re-read the board after a workflow state change because routing may move the task. Never guess or assume the id of a newly created board, list, task, tag, member, or comment — other items may have been added in the meantime; use only the `id=` value returned by the creation command, or re-list and match by name to find it. The same command response also carries the server-stamped `added_datetime` (and `edited_datetime`/`last_activity_datetime`) for the new task — report that creation datetime from the response instead of re-reading the task or guessing from the local clock. Likewise, marking a task done returns the server-stamped `done_datetime` in the same response — report the completion datetime from it rather than re-reading the task.

## Work in other project directories

Work often reaches outside the project you started in: a shared skill repo, a sibling app, a library. Before
editing in another directory, look for `taskitty.json` files there (its root and the sub-projects you touch: there
can be one or several). Read each one and track that part of the work in **its** workspace (its `databasePath`)
as well: `taskitty_start_work` before editing there, `taskitty_finish_work` when it's verified, the same way as
in the main project. A change that spans projects gets a task in each project's workspace, each saying what was
done there.

## Tags (required)

Every task gets tags as it's created: at least two, a **type** (Feature, Improvement, Bug, Serious Bug,
Optimization, Refactor, Documentation, Localization, Testing...) and an **area** (UI, UX, Visual, Animation,
Sound FX, Camera, Player, Networking, Level Design...), plus a size tag when it helps. Read the board's tags with
`taskitty_list_tags` and pass their ids as `tagIds` to `taskitty_start_work`, `taskitty_capture` and
`taskitty_create_task`; those responses say when a task still has fewer than two. Add a missing one with
`taskitty_set_task_tag`. Ideas and nice-to-haves also get an Idea tag where the board has one (create it with the
CLI `create-tag` if it doesn't). Never leave a task untagged.

## Milestones (required when the work belongs to one)

Milestones are the workspace's delivery phases (Milestones view in the app). Every task that belongs to a
milestone is linked to it. List them with `taskitty_list_milestones` and pass the ids as `milestoneIds` to
`taskitty_start_work`, `taskitty_capture` and `taskitty_create_task`; link or unlink later with
`taskitty_set_task_milestone`. **When you work on a task that has no milestone yet and needs one, specify it**:
`taskitty_get_task` shows `milestones: none`, and those responses say when a new task was left without one. Add a
missing milestone with `taskitty_create_milestone` (it reuses or creates the category by name) instead of
leaving the task unlinked. A milestone is marked done on its own once every linked task is done; it reopens when
an open task is linked to it or one of its tasks is reopened. `taskitty_set_milestone_done` sets it by hand.
CLI: `milestones`, `create-milestone-category`, `create-milestone`, `milestone-task`, `unmilestone-task`,
`milestone-done`.

## Task lifecycle (required)

When beginning implementation of an existing Taskitty task, immediately set its state to `doing` through `taskitty_set_task_state` and re-read it to confirm its routed list/state. Do this before making implementation changes, unless it is already `done`, `on_hold`, or explicitly awaiting review.

When the requested work is implemented and verified to the appropriate boundary, add the factual progress comment and structured finishing reflection, then set the task state to `done` yourself. Do not wait for the user merely to move a completed task. Human attention is required only for a real unresolved decision, external authority, missing input, or failed verification that prevents a truthful completion claim. In those cases, use the **Under Review** workflow below instead of setting `done`.

Never use raw HTTP, browser automation, Playwright, destructive deletes, or a made-up command for Taskitty. Use only registered workspaces.

## Recent work (calendar view)

When the user asks what they worked on (yesterday, this week, on a given day) or what's coming up, call `taskitty_activity`. It lists tasks by local day: done, worked on, added and scheduled (start/due), then overdue and upcoming ones. `days: 2` means yesterday and today; `from`/`to` take `YYYY-MM-DD`. Call it once per workspace (every `taskitty.json` in reach) to see work across projects, and answer from its output instead of guessing. CLI: `activity [--days N | --from D --to D] [--boards id,id] [--upcoming-days N]`.

## Connections (task links and graph)

Tasks are connected, and the desktop **Connections** view (left rail) draws it: tasks with their tags, milestones,
people and boards, plus every task link and `#tk:task` mention. Keep those connections true while you work, so the
user (and the next agent) can see what depends on what:

- **Before starting**, read the task: `taskitty_get_task` lists its links ("blocked by #12", "child of #7") and
  mentions. `taskitty_start_work` also warns when unfinished tasks still block it. If a blocker is not done, say so
  and ask before working around it.
- **Split work into subtasks** with `parentTaskId` on `taskitty_capture` / `taskitty_create_task` (or
  `taskitty_link_tasks` kind `parent`): one parent per task, no loops.
- **Record dependencies** with `blockedByTaskIds` (or kind `blocks`: from blocks to) as soon as you learn that one
  task has to wait for another. Use kind `related` for work that belongs together without an order.
- **Mention** related tasks as `#tk:task:<id>` in descriptions and comments; those become mention lines in the graph.
- Reflections link every follow-up and todo task they create back to the source (`follow_up`) automatically.

Refused links (self, missing task, duplicate, second parent, parent/blocks loop) come back with the reason.
`taskitty_list_task_links` lists a task's links with ids (and marks tasks in the trash), `taskitty_unlink_tasks`
removes one. `taskitty_export_graph` writes the workspace graph as a Graphify-compatible `graph.json` into the
project's `graphify-out/` folder (done tasks left out unless `includeDone`; `linkedOnly` keeps only connected tasks)
when you need to plan across many tasks. CLI: `task <id>` (shows links), `links <task_id>`, `link <from> <to> <kind>`,
`unlink <link_id>`, `graph-export [--out file]`.

## Mind map and Flow Chart

Every workspace has a **Mind map** and one **Flow Chart** (the desktop views of the same names). Use them when the user
asks for a map or diagram of a project (what unlocks when, how parts connect), not for task tracking.

- **Read first:** `taskitty_mindmap_list` (outline `- #id title (x, y)`, or `format: json`) and `taskitty_flowchart_get`
  (`{title, nodes, edges, groups}`).
- **Mind map:** `taskitty_mindmap_add` adds a whole tree in one call (one thought with `children`, or `thoughts: [...]`;
  `parentId` attaches it under an existing thought). Leave `x`/`y` out: new thoughts get the view's tidy tree layout,
  thoughts below them move down to make room, and a tidy tree stays tidy. It returns every new id in the same tree
  shape; use those ids, never guess.
  `taskitty_mindmap_update` edits title/body/parent/position, `taskitty_mindmap_remove` removes one (children move
  up; `recursive` drops the branch) and `taskitty_mindmap_tidy` re-arranges the map like the Tidy button.
- **Flow Chart:** `taskitty_flowchart_save` replaces the whole document, so read it first and send it back changed.
  Nodes are cards `{id, title, subtitle?, details?, kind?, icon?, color?, x?, y?}` (your own unique ids), edges
  `{from, to, label?, route?}` run left to right, groups `{title, nodeIds}` frame nodes. Leave positions out for an
  automatic left-to-right layout. Bad documents are refused with the exact field; nothing is stored then.
- The views load on open: an open Mind map or Flow chart view shows the change after switching away and back.

CLI: `mindmap [--json]`, `mindmap-add (--file tree.json | --title "t") [--parent id]`, `mindmap-update <id> ...`,
`mindmap-remove <id> [--recursive]`, `mindmap-tidy [--root id]`, `flowchart [--json]`, `flowchart-save --file doc.json`.

## Releases and versions

Each workspace keeps a release version (MAJOR.MINOR.PATCH, default 0.1.0). Keep it equal to the project's own version: read it with `taskitty_version` and set it with `taskitty_version` + `version` whenever the project's version changes (CLI: `version [X.Y.Z]`). A project that stamps each build with its date and time names releases MAJOR.MINOR.PATCH.yyyymmddHHMMss (0.11.0.20261208013000): set the workspace version to that full stamped version of the build that ships, so released tasks carry exactly the version players see.

When work ships (a deploy, a store release, a tagged build), release it with `taskitty_release`: every done task that isn't released yet gets released, a released date (default now) and the version it shipped in (default the workspace version). Narrow it with `boardId` or `taskIds`, and run it with `dry_run: true` first to see what it would release. Already released tasks are never touched again, so releasing after every deploy is safe. Only release work that actually went out; a done task that's still waiting for a deploy stays unreleased until then. CLI: `release [--version X.Y.Z] [--board id] [--tasks id,id] [--date ISO] [--dry-run]`.

## Session start (memory bank)

Before working on Taskitty-tracked projects, read this project's exports under `memory-bank/exports/<board-id>/` and treat them as the current board snapshot; refresh with `taskitty_export_board` when stale. The MCP export removes stale files automatically; the CLI fallback needs `--clean`. For a globally installed MCP process, use an absolute project export path so it does not resolve against the host application's directory. For LLM runs that only need recent work, pass `maxAgeDays`/`limit` to keep the snapshot small. See `references/memory-bank.md` for layout and rules.

## Human review (Under Review)

Boards created from Taskitty's default list template include an **Under Review** list — the parking lane for work that needs a human decision. When you reach such a point, do not block waiting for instructions:

1. Move the task to the board's `Under Review` list (`taskitty_move_task`; look up the list id by name with `get_board`). If the board has no such list yet, create it first (CLI fallback: `taskitty create-list <board_id> "Under Review"`). New boards from `taskitty_create_board` with the default template already have it.
2. Add a comment stating exactly which decision is needed and what you tried or considered.
3. Apply an appropriate tag (create one if the board lacks a fitting one) so the task stays findable.

Leave the task in `Under Review` until a human moves it on; do not mark it done yourself.

## Setup and fallback

Run [`scripts/install-taskitty-mcp.ps1`](scripts/install-taskitty-mcp.ps1) for Cline or [`scripts/install-taskitty-codex-mcp.ps1`](scripts/install-taskitty-codex-mcp.ps1) for Codex, then restart the host. The installers globally install a portable `taskitty-mcp` command, so host configuration contains no machine-specific skill path.

If MCP is unavailable, use the global CLI helper. It reads `taskitty.json` in the current project when present; otherwise use an explicit registered workspace. If the global skill is unavailable, use the matching checked-in mirror.

```sh
node "$USERPROFILE/.agents/skills/taskitty/scripts/taskitty-launcher.cjs" health
node "$USERPROFILE/.agents/skills/taskitty/scripts/taskitty-launcher.cjs" boards
```

```powershell
& "$env:USERPROFILE\.agents\skills\taskitty\scripts\taskitty.ps1" health
& "$env:USERPROFILE\.agents\skills\taskitty\scripts\taskitty.ps1" boards
```

See `references/cli.md` only when MCP is unavailable or a supported MCP operation is missing.
