# Taskitty CLI Reference

Use the bundled CLI for all Taskitty operations. Never call the API directly.

## Newly created ids

Never guess or assume the id of a newly created board, list, task, tag, member, or comment — other items may have been added in the meantime, so ids are not predictable. Use only the `id=` value printed by the creation command; if you missed it, re-list (`boards`, `board`, `list-tasks`, `tags`, `members`) and match by name instead of assuming a number.

## CLI entry points

Use the canonical global Taskitty skill folder. Its scripts preserve the current working directory, so run them from the target project root when `taskitty.json` or relative payload files matter. The repository-local copy is only a fallback when the global skill is unavailable.

Windows without Node:

%USERPROFILE%\.agents\skills\taskitty\scripts\taskitty.bat <action> [args]

PowerShell:

& "$env:USERPROFILE\.agents\skills\taskitty\scripts\taskitty.ps1" <action> [args]

Node 18+:

node "$USERPROFILE/.agents/skills/taskitty/scripts/taskitty-launcher.cjs" <action> [args]

Run `which` to inspect CLI/API resolution.

## Discovery

boards
board <board_id>
task <task_id>
list-tasks <list_id>
members
tags <board_id>
health

## Tasks

add <list_id> "Task name"
move <task_id> <list_id> [--target-workspace <path>]
rename <task_id> "New name"
description <task_id> "<markdown>"
delete <task_id>

doing <task_id>
off_doing <task_id>

done <task_id>
undone <task_id>

on_hold <task_id>
off_on_hold <task_id>

start-date <task_id> "<ISO-8601 UTC datetime>"
start-date <task_id> clear

due-date <task_id> "<ISO-8601 UTC datetime>"
due-date <task_id> clear

## Comments

comment <task_id> "<text>"
edit_comment <comment_id> "<new text>"
delete_comment <comment_id>

Use `@<path>` for free-text values when shell quoting or multiline content is inconvenient.

## Reflections

reflections <task_id> [options]

Available sections:

--cause
--solution
--troubles
--findings
--todos
--other

Optional:

--blog
--follow-up

`reflections` creates the structured finishing comment.

Use:

- Cause: why the work existed
- Solution: what changed, including relevant files
- Troubles: notable difficulties
- Findings: lessons and actual verification evidence
- Todos: remaining or follow-up work — each non-empty line becomes a new task in the list the card was in before completion (call `reflections` before `done`)
- Other: useful additional context

Do not claim verification that was not actually performed.

## Tags

tags <board_id>
create-tag <board_id> "name" [#rrggbb]
tag-task <task_id> <tag_id>
untag-task <task_id> <tag_id>

## Milestones

Workspace-wide delivery milestones. A milestone is done automatically once every task
linked to it is done, and reopens when an open task is linked or a linked task is reopened.
`task <task_id>` prints `milestones: none` for a task without one: link it when it belongs to a milestone.

milestones
create-milestone-category "name"
create-milestone <category_id> "name" [--due <ISO date>] [--description "text"]
milestone-task <task_id> <milestone_id>
unmilestone-task <task_id> <milestone_id>
milestone-done <milestone_id> [true|false]

PowerShell: same actions; `create-milestone <category_id> "name" ["<ISO due date>"]`.

## Members

members
create-member "name" [description]
member-task <task_id> <member_id>
unassign-member <task_id> <member_id>
board-member <board_id> <member_id>
unassign-board-member <board_id> <member_id>

## Boards and lists

create-board "Project board" "Optional description" [--template default]
delete-board <board_id>
move-board <board_id> --target-workspace <path>

create-list <board_id> "Backlog"
delete-list <list_id>
move-list <list_id> <board_id> [--target-workspace <path>]

Deleting a list also deletes its tasks through the database foreign-key cascade.

`create-board ... --template default` also creates the default lists (Done, Under Review, Doing, High/Normal/Low Priority, Ideas + Nice to have, On Hold, Cancelled) with Done/Doing/On Hold workflow routing and the default tags (with duration bands on the size tags), in one transaction, and prints every new id (`List: <id>  <name>`, `Tag: <id>  <name>`). It is the desktop's "Import default lists" + "Import default tags" done by the API; the template lives in the app (`frontend/res/templates/lists.json` and `tags.json`). PowerShell: `-Template default`. A new project's first board is "General" (see SKILL.md "Starting a new project").

## Workspaces and groups

Registry-level actions (they manage %APPDATA%\taskitty\workspaces.json; --workspace does not apply):

workspace-groups
create-workspace "name" [--group-id N | --group-alias X]
create-group "name" [--parent-id N | --parent-alias X]
assign-group <path-or-alias> [--group-id N | --group-alias X] | --ungroup

`workspace-groups` lists every named group with its id, stable alias and parent folder.

`create-workspace` creates a new empty workflow database (the MCP `taskitty_create_workspace` additionally creates the "General" board and, with `projectDirectory`, writes `taskitty.json`; from the CLI run `create-board "General" --template default --workspace <path>` and `project-config <folder> --workspace <path>` after it) in Taskitty's data directory and registers it (the desktop "New workspace" action). A pre-existing file with the same name is only adopted when it passes validation as a Taskitty database. The optional assignment takes an existing group by id or stable alias (`#tk:workspacegroup:<alias>` accepted); pass exactly one of the two flags.

`create-group` creates a named folder (the desktop "New folder" action). Sibling names are unique per parent (case-insensitive), and the stable alias is derived from the name at creation only — renaming never changes it. The optional parent takes an existing group by id or stable alias; omit both for a top-level folder.

`assign-group` moves a registered workspace into a named group, or out of one with `--ungroup` (the desktop "drag onto folder" action). The workspace is given by its registered path or stable alias (`#tk:workspace:<alias>` accepted); the target group by id or stable alias. Pass exactly one of `--group-id`, `--group-alias` or `--ungroup`.

PowerShell uses -GroupId / -GroupAlias, -Ungroup and -ParentId / -ParentAlias instead of the --flags.

## Attachments

attach <task_id> <file>
comment-attach <comment_id> <file>

`attach` uploads the file and sets it as the task cover.

## Project configuration

project-config [directory] [--replace] [--author-id N --author-name "name"]

PowerShell uses named parameters such as:

taskitty.ps1 project-config -Replace -AuthorId 4 -AuthorName "Agent"

See `workspace.md` for configuration behavior.

## Task links and graph

links <task_id>                                   explicit links (with link ids) plus #tk:task mentions
task <task_id>                                    also lists the task's links and mentions (blockers at a glance)
link <from_id> <to_id> <blocks|related|parent|follow_up>
unlink <link_id>
graph-export [--boards id,id] [--tags id,id] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--include-done] [--linked-only] [--max-nodes N] [--format graphify|taskitty] [--out graphify-out/graph.json]

`blocks`: from blocks to. `parent`: from is the parent of to (one parent per task, no loops). `related` has no
direction. `follow_up`: from is a follow-up of to (reflections write these automatically).

`graph-export` writes a Graphify-compatible node-link `graph.json` (default) or the raw Taskitty graph. Every Taskitty
item is a `document` node with `taskitty_kind`; relations are `references`, `blocks`, `related_to`, `parent_of`,
`follow_up_of`, `tagged`, `in_milestone`, `assigned_to` and `on_board`. Done tasks are left out unless
`--include-done`; `--linked-only` keeps only tasks with a reference or link. PowerShell: `links`, `link`, `unlink`, and `graph-export [-Out file]` (no filters).

## Mind map and Flow Chart

```text
mindmap [--json]                                  outline "- #id title (x, y)" (x/y = node centre), or raw rows
mindmap-add --file tree.json [--parent <id>]      a whole tree: {"thoughts":[{title, body?, x?, y?, children?:[...]}]}
mindmap-add --title "text" [--body "notes"] [--x N --y N] [--parent <id>]
mindmap-update <id> [--title "t"] [--body "n" | --clear-body] [--parent <id> | --topic] [--x N --y N]
mindmap-remove <id> [--recursive]                 children move up a level unless --recursive
mindmap-tidy [--root <id>]                        the view's Tidy layout, for the map or one topic's tree
flowchart [--json]                                {title, nodes, edges, groups}, the shape flowchart-save takes
flowchart-save --file doc.json                    replaces the flow chart (validated; nothing stored on error)
```

Thoughts without `x`/`y` are laid out like the Mind map's Tidy button: the first topic at (400, 300), branches balanced
left and right, a further topic below the map, new children below their parent's existing branches on its side. The
thoughts below them on that side move down to make room, and a topic tree that was tidy is tidied again, so a map built
over several calls stays neat; a hand-arranged one only makes room. One call adds up to 500 thoughts in one transaction.

A flow chart document (`flowchart-save`):

```json
{
  "title": "Unlocks",
  "nodes": [
    { "id": 1, "title": "Play a match", "kind": "Interface" },
    { "id": 2, "title": "Level 5", "subtitle": "Pistol", "kind": "Worker", "details": "Unlocked at 5,000 XP" }
  ],
  "edges": [ { "from": 1, "to": 2, "label": "XP", "route": "curve" } ],
  "groups": [ { "title": "PROGRESSION", "nodeIds": [1, 2] } ]
}
```

- **nodes**: 210x108 cards. `id` (positive, unique) and `title` are required. `kind` Service, Database, Queue, Worker,
  Interface, Cloud or Note brings the view's icon and accent (other text keeps the Service look); `icon`, `color`
  (`#rrggbb`), `subtitle` and `details` are optional. `x`/`y` is the card's top-left corner; leave both out for the auto
  layout: columns by the longest chain of incoming edges (300 px apart), rows 150 px apart (223 px when groups frame
  nodes, so frames never cut into another row), below any placed nodes.
- **edges**: `from`/`to` are node ids (right edge of one card to the left edge of the other); `label` optional; `route`
  `curve` (default) or `orthogonal`; `id` optional.
- **groups**: a labelled frame, `nodeIds` (fitted around those nodes) or an explicit `x`, `y`, `w`, `h`; `color`
  defaults to `#8c78ff`.
- Unknown fields, duplicate ids, edges to missing nodes, bad colors or half positions are refused with the field
  (`document: edges[0].to 9 is not a node id`). The stored payload always has every field the view needs.

API: `POST /v1/mindmap`, `POST /v1/mindmap/thoughts`, `PATCH|DELETE /v1/mindmap/thoughts/{id}`, `POST /v1/mindmap/tidy`,
`POST /v1/flowchart`, `POST /v1/flowchart/save` (all take `workspace`). MCP: `taskitty_mindmap_list`,
`taskitty_mindmap_add`, `taskitty_mindmap_update`, `taskitty_mindmap_remove`, `taskitty_mindmap_tidy`,
`taskitty_flowchart_get`, `taskitty_flowchart_save`.

## Markdown export

export-markdown <board_id> [--scope board|list|task] [--format lists|single] [--list-id N] [--task-id N] [--max-age-days N] [--limit N] [--clean] [--out file.md|dir/]

PowerShell filters:

-Tags id,id
-Members id,id
-Milestones id,id
-Versions v1,v2
-Due any|overdue|today
-HideHidden
-MaxAgeDays N
-Limit N
-Clean

`board` is the default scope.

`list` requires `--list-id`.

`task` requires `--task-id`.

`--format` controls packaging (default `lists`):

- `lists` — a `board-<id>.md` list index, one `list-<id>.md` task index per visible list, and one full-detail `task-<id>.md` per matching task (hidden lists skipped when `-HideHidden`). Board scope only; needs `--out <dir>` to write the files.
- `single` — one combined file for the whole board (or the single list/task file).

Without `--out`, a single-file export is written to stdout; a multi-file export requires `--out <dir>`.

Freshness and size limits (for LLM/API runs):

- `--max-age-days N` keeps only cards whose last activity is within N days. Last activity is the card's latest comment/edit timestamp (`last_activity_datetime`), falling back to its edited or added date when it has no comments yet.
- `--limit N` caps each list to its N most recently active cards, listed newest first; omitted matches are noted in the list index and their task files are not generated. Freshness is applied before the limit.

Stale export cleanup:

- `--clean` removes existing `board-*.md`, `list-*.md`, and `task-*.md` files from the output directory before writing, so a refresh never leaves behind task files that no longer match (for example after adding `--max-age-days` or `--limit`). Use it for every fresh LLM run; `delete-markdown <dir>` does the same sweep without exporting.

## API lifecycle

start
status
stop
token

`start` launches the installed `taskitty-api` sidecar when necessary.

`status` reports whether the API is running.

`stop` stops the recorded API process.

`token` reads the saved token. Never print or log it.

Only `start` launches the API executable. Other actions communicate with the configured API endpoint.

## Workspace selection (CLI fallback)

Task actions accept:

--workspace <registered database path>

PowerShell:

-Workspace <registered database path>

The CLI can infer a workspace from `taskitty.json` in its current working
directory, then fall back to Taskitty's active workspace. That compatibility
behavior is **CLI-only**. The MCP requires `workspace` on every
workspace-scoped operation, and the Taskitty skill requires the target
project's `databasePath`; do not reproduce CLI fallback behavior in an MCP
call.

For CLI fallback use, pass the target project's registered database path
explicitly whenever practical. Explicit workspace selection takes precedence
over `taskitty.json`.

## Cross-workspace moves

`move`, `move-list`, and `move-board` accept a target workspace (a registered database path):

move <task_id> <list_id> --target-workspace <path>
move-list <list_id> <board_id> --target-workspace <path>
move-board <board_id> --target-workspace <path>

PowerShell uses -TargetWorkspace.

With a target workspace, the item is copied into that registered workspace first and then removed from the source:

- A task travels with its comments, checklists/todos, attachments, tags and members; it gets a new id in the destination.
- A list travels with every card as a full task (same related rows); `board_id` refers to a board in the *destination* workspace.
- A board travels with its lists, tags, members, cards and workflow rules; rule target lists are remapped onto the copied lists and a rule whose target did not travel is disabled.

Members and comment authors are remapped by name across workspaces; tags match case-insensitively against the destination board. Without a target workspace, `move` and `move-list` stay inside the resolved workspace (desktop semantics). `move-board` requires a target workspace — same-workspace board moves are not supported by the API.

## Workflow routing

When workflow routing is configured:

- `done` can move a task to the configured Done list.
- `doing` can move a task to the configured Doing list.
- `on_hold` can move a task to the configured On Hold list.
- `undone`, `off_doing`, and `off_on_hold` do not move the task back.

After `done`, `doing`, or `on_hold`, refetch the board when placement matters.

## Releases

```sh
taskitty version                      # the workspace's release version
taskitty version 0.9.0                # set it (MAJOR.MINOR.PATCH), e.g. to match the project's version
taskitty version 0.11.0.20261208013000  # or with the build's stamp (yyyymmddHHMMss), for a project that stamps builds
taskitty release --dry-run            # which done, unreleased tasks would be released
taskitty release                      # release them all: released date = now, version = workspace version
taskitty release --version 0.9.1 --board 1 --date 2026-11-07T12:00:00Z
taskitty release --tasks 12,14        # only these tasks (still only if they're done and unreleased)
```

API: `POST /v1/workspace/version {version?}` and `POST /v1/release {version?, board_id?, task_ids?, released_datetime?, dry_run?}`; both take the usual `workspace` field. MCP: `taskitty_version`, `taskitty_release`.

### Agent context

```sh
taskitty agent-context                # SOUL.md + USER.md + this workspace's project prompt, as one Markdown document
```

Read it first in every session. API: `POST /v1/agent-context {workspace?}` returns `markdown`, `soul_md`, `user_md`, `project_prompt`, `soul_path`, `user_path`. MCP: `taskitty_agent_context`. Offline, the CLI prints the global files from `%APPDATA%\taskitty\agent-context\` without the project prompt.

### Activity (calendar view)

```sh
taskitty activity                         # last 7 days incl. today, then overdue and the next 7 days
taskitty activity --days 2                # yesterday and today
taskitty activity --from 2026-11-01 --to 2026-11-07 --upcoming-days 0
taskitty activity --boards 3,10           # only these boards
```

Groups tasks by local day: `done` (done_datetime), `worked on` (last_activity_datetime, only on days the task was not added or finished), `added` (added_datetime) and `starts`/`due` for open tasks. Then an Overdue section (open tasks due before today) and Upcoming. Read-only; built from `POST /v1/boards`, `/v1/boards/{id}` and `/v1/lists/{id}/tasks`, so it needs no API change. MCP: `taskitty_activity`.

## Reporting

Always report Taskitty IDs together with human-readable names.

Prefer:

card "Ship CLI client" (id=44) in list "Done" (id=12) on board "My Project" (id=3)

Avoid reporting bare IDs such as:

list 12
card 44
