#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const configuredCli = (process.env.TASKITTY_CLI || path.join(scriptDirectory, "taskitty-launcher.cjs")).trim();
// The urage-blog launcher lives in the sibling skill; blog tools below delegate to it. It is resolved lazily so the
// Taskitty MCP stays usable when the blog skill is absent. Override with URAGE_BLOG_CLI if it lives elsewhere.
const blogCli = (process.env.URAGE_BLOG_CLI || path.join(scriptDirectory, "..", "..", "urage-blog", "scripts", "urage-blog-launcher.cjs")).trim();
const projectDirectory = process.env.TASKITTY_PROJECT_DIR ? path.resolve(process.env.TASKITTY_PROJECT_DIR) : process.cwd();
const memoryBankConfigPath = path.join(scriptDirectory, "..", "resources", "config.json");
const memoryBankDirectory = (() => {
  try {
    const configured = JSON.parse(readFileSync(memoryBankConfigPath, "utf8"))?.["memory-bank"]?.directory;
    if (typeof configured === "string" && configured.trim() && !path.isAbsolute(configured)) return configured.trim();
  } catch { /* The default keeps the MCP server usable if its optional config is absent or malformed. */ }
  return "memory-bank";
})();
if (!existsSync(configuredCli)) throw new Error(`Taskitty CLI was not found: ${configuredCli}. Set TASKITTY_CLI to taskitty-launcher.cjs.`);

const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const positiveInteger = { type: "integer", minimum: 1 };
const localDate = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };
const requiredWorkspace = { type: "string", minLength: 1, description: "Required registered Taskitty database path from the target project's taskitty.json. Never rely on the MCP host's active workspace." };
// Mind map thought as written by taskitty_mindmap_add. children nest the same shape to any depth (kept as plain
// objects in the schema because not every MCP host resolves recursive $refs; the API validates every level).
const mindmapCoordinate = { type: "number", minimum: -100000, maximum: 100000 };
const mindmapThought = object({
  title: { type: "string", minLength: 1, maxLength: 500 },
  body: { type: "string", maxLength: 20000, description: "Optional notes shown in the inspector." },
  x: { ...mindmapCoordinate, description: "Optional centre x on the canvas; give x and y together or neither (tidy layout)." },
  y: { ...mindmapCoordinate, description: "Optional centre y on the canvas." },
  children: { type: "array", items: { type: "object" }, description: "Optional sub-thoughts, each {title, body?, x?, y?, children?}." },
}, ["title"]);
const hexColor = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const flowNode = object({
  id: { ...positiveInteger, description: "Your id for this node, unique in the document; edges and group nodeIds refer to it." },
  title: { type: "string", minLength: 1, maxLength: 2000 },
  subtitle: { type: "string", maxLength: 2000, description: "Small line under the title." },
  details: { type: "string", maxLength: 2000, description: "Longer text shown in the inspector." },
  kind: { type: "string", maxLength: 2000, description: "Label above the title. Service, Database, Queue, Worker, Interface, Cloud or Note bring the view's icon and accent; any other text works with the Service look. Default Service." },
  icon: { type: "string", maxLength: 2000, description: "Optional glyph in the card, e.g. ◆ ▱ ⇢ ⚙ ◫ ☁ ✦ (defaults from kind)." },
  color: { ...hexColor, description: "Optional accent #rrggbb (defaults from kind)." },
  x: { ...mindmapCoordinate, description: "Optional left edge of the 210x108 card; give x and y together or neither (auto layout left to right along the edges)." },
  y: { ...mindmapCoordinate, description: "Optional top edge of the card." },
}, ["id", "title"]);
const flowEdge = object({
  id: { ...positiveInteger, description: "Optional; numbered automatically." },
  from: { ...positiveInteger, description: "Source node id (arrow starts at its right edge)." },
  to: { ...positiveInteger, description: "Target node id (arrow ends at its left edge)." },
  label: { type: "string", maxLength: 2000, description: "Optional text on the connection." },
  route: { type: "string", enum: ["curve", "orthogonal"], description: "Default curve." },
}, ["from", "to"]);
const flowGroup = object({
  id: { ...positiveInteger, description: "Optional; numbered automatically." },
  title: { type: "string", maxLength: 2000, description: "Label at the group's top left, usually UPPER CASE." },
  color: { ...hexColor, description: "Optional accent #rrggbb (default #8c78ff)." },
  nodeIds: { type: "array", items: positiveInteger, minItems: 1, description: "Frame these nodes (fitted with padding after layout). Use instead of x/y/w/h." },
  x: mindmapCoordinate, y: mindmapCoordinate, w: { type: "number", exclusiveMinimum: 0 }, h: { type: "number", exclusiveMinimum: 0 },
});
const optionalTargetWorkspace = { type: "string", minLength: 1, description: "Optional registered Taskitty database path to move into (cross-workspace). The item is copied there and removed from the source; ids in this parameter's context refer to the destination workspace. Omit for same-workspace moves." };
const instructions = "FIRST, before any other work in a session, call taskitty_agent_context with the project's workspace and follow it: it returns the user's SOUL.md (how you behave), USER.md (who the user is and how they work) and the project-specific system prompt; the project prompt wins on conflicts, then USER.md, then SOUL.md. When the user asks to change or remember something in them, use taskitty_update_agent_context. Use these MCP tools with the Taskitty skill: the skill selects the project, reads its memory-bank context, and governs lifecycle; this MCP performs every Taskitty read/write. When you edit in another project directory, read every taskitty.json there (one or several) and track that work in those workspaces too. Every new task is tagged: pass at least two tagIds (a type and an area; taskitty_list_tags lists them) to taskitty_start_work, taskitty_capture and taskitty_create_task. Every workspace-scoped tool requires the registered databasePath from that project's taskitty.json, so it cannot silently use the host or active workspace. To answer what the user worked on (yesterday, this week, a given day) or what's due, call taskitty_activity for each project's workspace. Before you create any task (taskitty_start_work with a title, taskitty_capture, taskitty_create_task), look for it first: call taskitty_find_tasks with a few keywords of the request. It searches every list of the board (Doing, priority lists, Under Review, Ideas, On Hold, Done...). If a match is the same work, use it: taskitty_start_work with its taskId, or a comment on it; if it is done but came back, reopen it or link the new task to it (follow_up). Only create a new task when nothing on the board covers it. For everyday work use taskitty_start_work before the first edit, taskitty_finish_work when verified, and taskitty_capture for anything that comes up mid-task. Housekeeping prompts are not board items: merging, pushing, committing or deploying work that is already tracked ('merge X when done', 'deploy when done'), rerunning tests, and questions get no task, capture or comment repeating the instruction; the result goes on the board only as part of the tracked work it ships. Inspect the board and affected task before changing it. Keep title, description, tags, members, milestones, start and due dates current. Milestones: every task that belongs to a delivery milestone is linked to it (milestoneIds on taskitty_start_work / taskitty_capture / taskitty_create_task, or taskitty_set_task_milestone); when you touch a task that has no milestone yet and needs one, link it (taskitty_list_milestones lists them, taskitty_create_milestone adds one). A milestone is marked done on its own once all its tasks are done. Use add_reflection before marking completed work done. Never guess or assume the id of a newly created board, list, task, tag, member, or comment — other items may have been added in the meantime; use only the id returned by the creation response, or discover it with a list/get call. Do not use raw HTTP, browser automation, Playwright, arbitrary commands, destructive CLI actions, or unregistered workspaces. Boards from the default list template include an \"Under Review\" list — park tasks that need a human decision there (move + explanatory comment + tag) instead of blocking or marking them done. At the end of a session, only tasks someone is really working on stay in Doing: move every task you leave there that you can't finish and that needs no human decision back to its priority list (or Backlog) with a comment saying where it stands, so nothing gets forgotten. Blog tools (blog_health, blog_status, blog_posts, blog_endpoint, blog_publish, blog_post_get, blog_update, blog_trash, blog_restore, blog_upload_image) delegate to the urage-blog launcher and use only the credentials Taskitty already saved in its vault — never pass a password; prefer dry_run before publishing or updating. Edit an existing post with blog_update (by slug) instead of publishing a second copy. Tasks are connected (the desktop Connections view draws it): taskitty_get_task lists a task's links and #tk:task mentions, and taskitty_start_work warns when unfinished tasks still block it. Record connections as you learn them: split work into subtasks with parentTaskId (taskitty_capture / taskitty_create_task) or taskitty_link_tasks kind parent, record dependencies with blockedByTaskIds or kind blocks, and mention related tasks as #tk:task:<id> in descriptions and comments. taskitty_export_graph writes the workspace graph as a Graphify graph.json for planning across many tasks. Each workspace also has a Mind map and a Flow Chart (desktop views): read them with taskitty_mindmap_list and taskitty_flowchart_get; draw with taskitty_mindmap_add (a whole tree in one call, tidy layout when x/y are left out), taskitty_mindmap_update/remove/tidy and taskitty_flowchart_save (whole document, validated, auto layout left to right); read before you replace a flow chart.";
// What every agent reads first: a new project gets its own workspace, taskitty.json and "General" board.
const newProjectInstructions = "NEW PROJECT: when the project you work in has no taskitty.json (and is not an umbrella folder whose sub-projects have their own), set it up before anything else, even before taskitty_agent_context: taskitty_create_workspace with name (the project's name) and projectDirectory (the project's absolute folder) creates and registers its own workspace database, writes taskitty.json there linking to it, and creates the \"General\" board with the app's default lists (Done, Under Review, Doing, High/Normal/Low Priority, Ideas + Nice to have, On Hold, Cancelled, with Done/Doing/On Hold routing) and default tags, all in one call that returns every new id. Never track a new project in another project's workspace. A workspace that has no board yet gets one with taskitty_create_board (template default); a registered workspace that is not linked to its project folder gets its taskitty.json with taskitty_project_config. Then call taskitty_agent_context and taskitty_start_work in the new workspace.";
const tools = [
  { name: "taskitty_agent_context", description: "Call this FIRST in every session, before reading the board or editing anything. Returns the agent context to follow for the whole session: SOUL.md (agent personality and working principles, all projects), USER.md (who the user is, preferences, how to answer, all projects) and the workspace's project system prompt. The project prompt wins on conflicts, then USER.md, then SOUL.md. To change one, use taskitty_update_agent_context.", inputSchema: object({ workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_update_agent_context", description: "Change the agent context the user and every agent share: target user (USER.md: who the user is, preferences, how to answer; all projects), soul (SOUL.md: how agents behave and sound; all projects) or project (this workspace's system prompt). mode replace (default) makes content the whole document: read it first with taskitty_agent_context and send the full rewritten text (rewrite, extend, regroup). mode append adds content as one bullet under ## Notes, for a single thing to remember. Only change these when the user asks or clearly wants something remembered for every session; keep secrets and credentials out. Returns the saved size.", inputSchema: object({ workspace: requiredWorkspace, target: { type: "string", enum: ["user", "soul", "project"] }, content: { type: "string", minLength: 1, maxLength: 65536 }, mode: { type: "string", enum: ["replace", "append"] } }, ["workspace", "target", "content"]) },
  { name: "taskitty_health", description: "Check whether the configured Taskitty local API is reachable through the bundled CLI.", inputSchema: object({}) },
  { name: "taskitty_list_boards", description: "List boards in the explicit registered workspace.", inputSchema: object({ workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_get_board", description: "Get a board and its lists in the explicit registered workspace.", inputSchema: object({ boardId: positiveInteger, workspace: requiredWorkspace }, ["boardId", "workspace"]) },
  { name: "taskitty_list_tasks", description: "List tasks in one Taskitty list in the explicit registered workspace.", inputSchema: object({ listId: positiveInteger, workspace: requiredWorkspace }, ["listId", "workspace"]) },
  { name: "taskitty_find_tasks", description: "Search a board for tasks already on it, before creating one: matches the words of query against the title of every task in every list (Doing, priority lists, Under Review, Ideas, On Hold, Done, Cancelled...). Returns the best matches with their id, list and state. Use it every time before taskitty_start_work with a title, taskitty_capture or taskitty_create_task; if one is the same work, use that task instead of making a second.", inputSchema: object({ query: { type: "string", minLength: 1, maxLength: 500, description: "A few keywords of the work, e.g. 'minimap bots house'." }, boardId: { ...positiveInteger, description: "Optional; defaults to every board in the workspace." }, limit: { type: "integer", minimum: 1, maximum: 100, description: "Optional; most matches to return (default 20)." }, workspace: requiredWorkspace }, ["query", "workspace"]) },
  { name: "taskitty_get_task", description: "Get a Taskitty task with its details, comments and connections (task links such as blocked by / parent of, and #tk:task mentions) in the explicit registered workspace.", inputSchema: object({ taskId: positiveInteger, workspace: requiredWorkspace }, ["taskId", "workspace"]) },
  { name: "taskitty_list_tags", description: "List tags for a board in the explicit registered workspace.", inputSchema: object({ boardId: positiveInteger, workspace: requiredWorkspace }, ["boardId", "workspace"]) },
  { name: "taskitty_list_members", description: "List available members in the explicit registered workspace.", inputSchema: object({ workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_start_work", description: "Start tracking work in one call, before the first edit. Give a title to create a task in the board's Doing list, or a taskId to pick up an existing one. Before giving a title, call taskitty_find_tasks: if the work is already on the board, pass its taskId instead. An identical title already in Doing is reused. Sets the task to doing and applies any tagIds. Link it to its milestone with milestoneIds when it belongs to one. Always tag it: pass at least two tagIds (from taskitty_list_tags), a type (Feature, Improvement, Bug...) and an area (UI, Visual, Networking...). Returns the task id for taskitty_finish_work, plus a heads-up when unfinished tasks still block it (task links). At session end, nothing you can't finish stays in Doing: finish it, park it in Under Review, or move it back to its priority list (or Backlog).", inputSchema: object({ title: { type: "string", minLength: 1, maxLength: 500 }, taskId: positiveInteger, description: { type: "string", maxLength: 50000 }, tagIds: { type: "array", items: positiveInteger }, milestoneIds: { type: "array", items: positiveInteger, description: "Delivery milestones this task counts toward (taskitty_list_milestones lists them). Give one whenever the task belongs to a milestone." }, boardId: { ...positiveInteger, description: "Optional; defaults to the workspace's first board." }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_finish_work", description: "Finish a task in one call: saves the reflection and marks it done. verified is required and says what was actually tested and how. Use the Under Review list instead if a human decision is still open; if the work can't be finished this session and needs no decision, move it back to its priority list (or Backlog) instead of leaving it in Doing. Every line in todos creates a follow-up task.", inputSchema: object({ taskId: positiveInteger, verified: { type: "string", minLength: 1, maxLength: 50000, description: "What was tested and how. Say plainly what was not." }, solution: { type: "string", maxLength: 50000 }, findings: { type: "string", maxLength: 50000 }, troubles: { type: "string", maxLength: 50000 }, todos: { type: "string", maxLength: 50000 }, other: { type: "string", maxLength: 50000 }, workspace: requiredWorkspace }, ["taskId", "verified", "workspace"]) },
  { name: "taskitty_capture", description: "Add a one-line task without leaving the current work, for a request that arrives mid-task or something to do later. Call taskitty_find_tasks first: if it is already on the board, comment on that task instead of adding a second. Use parentTaskId for a subtask of the current work and blockedByTaskIds when it has to wait for other tasks. Goes to the Normal Priority list unless priority says otherwise. Link it to its milestone with milestoneIds when it belongs to one. Always tag it: pass at least two tagIds (from taskitty_list_tags), a type (Feature, Improvement, Bug...) and an area (UI, Visual, Networking...).", inputSchema: object({ title: { type: "string", minLength: 1, maxLength: 500 }, description: { type: "string", maxLength: 50000 }, tagIds: { type: "array", items: positiveInteger }, milestoneIds: { type: "array", items: positiveInteger, description: "Delivery milestones this task counts toward (taskitty_list_milestones lists them). Give one whenever the task belongs to a milestone." }, priority: { type: "string", enum: ["high", "normal", "low"] }, boardId: { ...positiveInteger, description: "Optional; defaults to the workspace's first board." }, parentTaskId: { ...positiveInteger, description: "Optional; the new task becomes a child (subtask) of this task." }, blockedByTaskIds: { type: "array", items: positiveInteger, description: "Optional; tasks that must be finished first (each blocks the new task)." }, workspace: requiredWorkspace }, ["title", "workspace"]) },
  { name: "taskitty_create_task", description: "Create a task in an existing list in the explicit registered workspace. Call taskitty_find_tasks first and only create it when nothing on the board covers it. parentTaskId makes it a subtask; blockedByTaskIds records what it waits for. Inspect the board first. The response returns the created task's id and the server-stamped added_datetime; never guess either — task creation never accepts an added date. Link it to its milestone with milestoneIds when it belongs to one. Always tag it: pass at least two tagIds (from taskitty_list_tags), a type (Feature, Improvement, Bug...) and an area (UI, Visual, Networking...).", inputSchema: object({ listId: positiveInteger, title: { type: "string", minLength: 1, maxLength: 500 }, description: { type: "string", maxLength: 50000 }, tagIds: { type: "array", items: positiveInteger }, milestoneIds: { type: "array", items: positiveInteger, description: "Delivery milestones this task counts toward (taskitty_list_milestones lists them). Give one whenever the task belongs to a milestone." }, parentTaskId: { ...positiveInteger, description: "Optional; the new task becomes a child (subtask) of this task." }, blockedByTaskIds: { type: "array", items: positiveInteger, description: "Optional; tasks that must be finished first (each blocks the new task)." }, workspace: requiredWorkspace }, ["listId", "title", "workspace"]) },
  { name: "taskitty_update_task", description: "Update a task in the explicit registered workspace. Use ISO-8601 UTC dates, or clear to remove a date.", inputSchema: object({ taskId: positiveInteger, title: { type: "string", minLength: 1, maxLength: 500 }, description: { type: "string", maxLength: 50000 }, startDate: { type: "string", minLength: 1 }, dueDate: { type: "string", minLength: 1 }, workspace: requiredWorkspace }, ["taskId", "workspace"]) },
  { name: "taskitty_set_task_state", description: "Set one task state in the explicit registered workspace. Set doing when implementation starts; after verified work, a progress comment, and finishing reflection, set done unless a real unresolved human decision requires Under Review. The response reports the server-stamped done_datetime when the task becomes done.", inputSchema: object({ taskId: positiveInteger, state: { type: "string", enum: ["doing", "not_doing", "done", "not_done", "on_hold", "not_on_hold"] }, workspace: requiredWorkspace }, ["taskId", "state", "workspace"]) },
  { name: "taskitty_set_task_tag", description: "Add or remove one existing tag from a task in the explicit registered workspace.", inputSchema: object({ taskId: positiveInteger, tagId: positiveInteger, present: { type: "boolean" }, workspace: requiredWorkspace }, ["taskId", "tagId", "present", "workspace"]) },
  { name: "taskitty_list_milestones", description: "List the workspace's delivery milestones by category: id, name, done state, linked tasks done/total and due date. A milestone is done once every task linked to it is done (marked automatically); taskitty_set_milestone_done sets it by hand.", inputSchema: object({ workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_set_task_milestone", description: "Link a task to a milestone (present true) or remove it (present false). Every task that belongs to a milestone should be linked to it; give it to tasks that have none yet and need one. Linking an open task reopens a done milestone; once all its tasks are done the milestone is done again.", inputSchema: object({ taskId: positiveInteger, milestoneId: positiveInteger, present: { type: "boolean" }, workspace: requiredWorkspace }, ["taskId", "milestoneId", "present", "workspace"]) },
  { name: "taskitty_create_milestone", description: "Create a milestone. Give categoryId, or categoryName to use (or create) a category of that name. Optional dueDate (ISO-8601) and description. List first with taskitty_list_milestones so you do not create a second copy. Returns the new milestone id.", inputSchema: object({ name: { type: "string", minLength: 1, maxLength: 500 }, categoryId: positiveInteger, categoryName: { type: "string", minLength: 1, maxLength: 500 }, dueDate: { type: "string", description: "Optional ISO-8601 date or datetime." }, description: { type: "string", maxLength: 50000 }, workspace: requiredWorkspace }, ["name", "workspace"]) },
  { name: "taskitty_set_milestone_done", description: "Mark a milestone done or open by hand. Milestones also complete on their own when every linked task is done.", inputSchema: object({ milestoneId: positiveInteger, done: { type: "boolean" }, workspace: requiredWorkspace }, ["milestoneId", "done", "workspace"]) },
  { name: "taskitty_move_task", description: "Move a task from the explicit registered workspace. Cross-workspace moves require targetWorkspace and remove the source after copying. A same-workspace move into a board's Done target list also reports the server-stamped done_datetime. At session end, use it to move unfinished tasks that need no human decision out of Doing back to their priority list (or Backlog).", inputSchema: object({ taskId: positiveInteger, listId: positiveInteger, targetWorkspace: optionalTargetWorkspace, workspace: requiredWorkspace }, ["taskId", "listId", "workspace"]) },
  { name: "taskitty_move_list", description: "Move a list from the explicit registered workspace. Cross-workspace moves require targetWorkspace and remove the source after copying.", inputSchema: object({ listId: positiveInteger, boardId: positiveInteger, targetWorkspace: optionalTargetWorkspace, workspace: requiredWorkspace }, ["listId", "boardId", "workspace"]) },
  { name: "taskitty_move_board", description: "Move an entire board from the explicit registered workspace into targetWorkspace. Cross-workspace only.", inputSchema: object({ boardId: positiveInteger, targetWorkspace: { type: "string", minLength: 1 }, workspace: requiredWorkspace }, ["boardId", "targetWorkspace", "workspace"]) },
  { name: "taskitty_add_comment", description: "Add a progress comment to a task in the explicit registered workspace.", inputSchema: object({ taskId: positiveInteger, message: { type: "string", minLength: 1, maxLength: 50000 }, workspace: requiredWorkspace }, ["taskId", "message", "workspace"]) },
  { name: "taskitty_delete_comment", description: "Delete one comment from a task in the explicit registered workspace, e.g. a duplicate you posted twice or one on the wrong task. Take commentId from taskitty_get_task (\"Comment <id>[...]\"), never guess it, and check it is the comment you mean first. The delete is permanent: delete another person's comment only when the user asks.", inputSchema: object({ commentId: positiveInteger, workspace: requiredWorkspace }, ["commentId", "workspace"]) },
  { name: "taskitty_add_reflection", description: "Create a structured finishing reflection in the explicit registered workspace. Call before setting a task done; every non-empty todos line creates a new task.", inputSchema: object({ taskId: positiveInteger, cause: { type: "string", maxLength: 50000 }, solution: { type: "string", maxLength: 50000 }, troubles: { type: "string", maxLength: 50000 }, findings: { type: "string", maxLength: 50000 }, todos: { type: "string", maxLength: 50000, description: "Optional; omit or pass an empty string for no follow-up tasks. Every non-empty line creates one new task." }, other: { type: "string", maxLength: 50000 }, createBlogPost: { type: "boolean" }, createFollowUpTask: { type: "boolean" }, workspace: requiredWorkspace }, ["taskId", "workspace"]) },
  { name: "taskitty_export_board", description: "Export explicit-workspace board state to Markdown. outputDirectory must be inside the target project's memory-bank/exports directory; stale task files are cleaned by default.", inputSchema: object({ boardId: positiveInteger, outputDirectory: { type: "string", minLength: 1 }, maxAgeDays: { type: "integer", minimum: 1, description: "Optional; keep only cards whose last activity is within this many days." }, limit: { type: "integer", minimum: 1, description: "Optional; per list, keep at most this many of the most recently active cards." }, clean: { type: "boolean" }, workspace: requiredWorkspace }, ["boardId", "outputDirectory", "workspace"]) },
  { name: "taskitty_export_graph", description: "Export the workspace Connections graph (tasks, tags, milestones, members, boards; edges from #tk:task references, task links and assignments) as a Graphify-compatible graph.json (NetworkX node-link, every Taskitty item is a document node with taskitty_kind; relations references, blocks, related_to, parent_of, follow_up_of, tagged, in_milestone, assigned_to, on_board). out must be a .json file inside a project's graphify-out directory (default <project>/graphify-out/graph.json). Done tasks are left out unless includeDone. Returns the path and node/link counts.", inputSchema: object({ out: { type: "string", minLength: 1 }, boardIds: { type: "array", items: positiveInteger }, tagIds: { type: "array", items: positiveInteger }, from: { ...localDate, description: "Optional; tasks added or due on/after this local date." }, to: { ...localDate, description: "Optional; tasks added or due on/before this local date." }, includeDone: { type: "boolean" }, linkedOnly: { type: "boolean", description: "Only tasks with at least one #tk:task reference or task link." }, format: { type: "string", enum: ["graphify", "taskitty"], description: "graphify (default) or the raw Taskitty graph." }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_list_task_links", description: "List a task's explicit links (blocks / blocked by, parent / child, related, follow-up) with link ids, plus the tasks it mentions and is mentioned in via #tk:task references. Read-only.", inputSchema: object({ taskId: positiveInteger, workspace: requiredWorkspace }, ["taskId", "workspace"]) },
  { name: "taskitty_link_tasks", description: "Link two tasks. kind blocks: fromTaskId blocks toTaskId. parent: fromTaskId is the parent of toTaskId (one parent per task). related: no direction. follow_up: fromTaskId is a follow-up of toTaskId. Refused with a reason for self links, missing tasks, duplicates, a second parent, or a parent/blocks loop. Returns the link id.", inputSchema: object({ fromTaskId: positiveInteger, toTaskId: positiveInteger, kind: { type: "string", enum: ["blocks", "related", "parent", "follow_up"] }, workspace: requiredWorkspace }, ["fromTaskId", "toTaskId", "kind", "workspace"]) },
  { name: "taskitty_unlink_tasks", description: "Remove one task link by its id (from taskitty_list_task_links).", inputSchema: object({ linkId: positiveInteger, workspace: requiredWorkspace }, ["linkId", "workspace"]) },
  { name: "taskitty_activity", description: "Calendar view of the workspace by local day: which tasks were done, worked on (last activity), added and scheduled (start/due) in a date range, then overdue and upcoming ones. Use it to answer what the user worked on yesterday, this week or on a given day. Read-only. Defaults to the last 7 days including today; days: 1 = today, 2 = yesterday and today. Call it once per workspace (every taskitty.json) for a picture across projects.", inputSchema: object({ days: { type: "integer", minimum: 1, maximum: 366, description: "Optional; the last N days including today. Do not combine with from/to." }, from: { ...localDate, description: "Optional inclusive local start date, YYYY-MM-DD." }, to: { ...localDate, description: "Optional inclusive local end date, YYYY-MM-DD; defaults to today." }, boardIds: { type: "array", items: positiveInteger, description: "Optional; defaults to all boards." }, upcomingDays: { type: "integer", minimum: 0, maximum: 366, description: "Optional; also list start/due dates in the next N days after the range (default 7, 0 = off)." }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_release", description: "Release done tasks: every done task that isn't released yet (in the workspace, one board, or the given task ids) gets released, a released date and the version it shipped in. version defaults to the workspace version (taskitty_version) and released_datetime to now. Use dry_run first to see which tasks it would release.", inputSchema: object({ version: { type: "string", description: "MAJOR.MINOR.PATCH, optionally with the build's stamp as a 4th part (yyyymmddHHMMss), e.g. 0.9.0 or 0.11.0.20261208013000. Defaults to the workspace version." }, boardId: positiveInteger, taskIds: { type: "array", items: positiveInteger }, released_datetime: { type: "string", description: "Optional ISO datetime of the release; defaults to now." }, dry_run: { type: "boolean" }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_version", description: "Show the workspace's release version, or set it to match the project's own version before releasing tasks: MAJOR.MINOR.PATCH, or with the build's date and time as a 4th part (MAJOR.MINOR.PATCH.yyyymmddHHMMss) when the project stamps its builds.", inputSchema: object({ version: { type: "string", description: "Optional new version, e.g. 0.9.0 or 0.11.0.20261208013000. Omit to just read it." }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_generate_report", description: "Generate Progress, Changelog, or Roadmap Markdown from the explicit registered workspace.", inputSchema: object({ kind: { type: "string", enum: ["progress", "changelog", "roadmap"] }, boards: { type: "array", items: positiveInteger }, tags: { type: "array", items: { type: "string" } }, milestones: { type: "array", items: positiveInteger }, versions: { type: "array", items: { type: "string" } }, from_date: { type: "string", description: "Optional inclusive ISO date or timestamp." }, to_date: { type: "string", description: "Optional exclusive ISO date or timestamp." }, includeUpcoming: { type: "boolean" }, includeHiddenCards: { type: "boolean" }, includeHiddenLists: { type: "boolean" }, preferDoneMessage: { type: "boolean" }, workspace: requiredWorkspace }, ["kind", "workspace"]) },
  { name: "taskitty_list_workspace_groups", description: "List named workspace groups (folders) with id, stable alias and parent. Registry-level operation; no workspace argument applies.", inputSchema: object({}) },
  { name: "taskitty_create_workspace", description: "Set up a NEW project's Taskitty workspace in one call: creates a new workflow database in Taskitty's data directory and registers it (the desktop \"New workspace\" action), creates its \"General\" board from the default template (the app's default lists with Done/Doing/On Hold workflow routing, plus the default tags; generalBoard: false skips it), and, with projectDirectory, writes that folder's taskitty.json linking to the new database (refused before anything is created if the folder already has a taskitty.json). Returns the database path and every new board, list and tag id; use those, never guess. Optionally assign it to an existing group by groupId or groupAlias. Registry-level operation; no workspace argument applies.", inputSchema: object({ name: { type: "string", minLength: 1, maxLength: 500, description: "The project's name; also the database file name." }, projectDirectory: { type: "string", minLength: 1, description: "Optional absolute path of the project folder (repository root) to write taskitty.json into." }, generalBoard: { type: "boolean", description: "Create the \"General\" board with the default lists and tags (default true)." }, groupId: positiveInteger, groupAlias: { type: "string", minLength: 1 } }, ["name"]) },
  { name: "taskitty_create_board", description: "Create a board in the explicit registered workspace. template default (the default) gives it the app's default lists (Done, Under Review, Doing, High/Normal/Low Priority, Ideas + Nice to have, On Hold, Cancelled) with Done/Doing/On Hold workflow routing and the default tags (types, areas and size tags with duration bands), the same as the desktop's \"Import default lists\" and \"Import default tags\"; template empty makes a board without lists. A new project's first board is called \"General\". Returns the board id and every list and tag id.", inputSchema: object({ name: { type: "string", minLength: 1, maxLength: 500 }, description: { type: "string", maxLength: 50000 }, template: { type: "string", enum: ["default", "empty"], description: "Default: default." }, workspace: requiredWorkspace }, ["name", "workspace"]) },
  { name: "taskitty_project_config", description: "Link a project folder to a registered workspace: writes taskitty.json (databasePath, apiBaseUrl, tokenFile, workspaceRegistry) into directory and remembers the folder for that workspace. An existing taskitty.json is only replaced with replace: true. For a brand-new project use taskitty_create_workspace with projectDirectory instead, which does this too.", inputSchema: object({ directory: { type: "string", minLength: 1, description: "Absolute path of the project folder (repository root)." }, replace: { type: "boolean" }, workspace: requiredWorkspace }, ["directory", "workspace"]) },
  { name: "taskitty_create_workspace_group", description: "Create a named workspace group (folder) in the registry (the desktop \"New folder\" action). Optionally nest it under an existing parent by parentId or parentAlias. Registry-level operation; no workspace argument applies.", inputSchema: object({ name: { type: "string", minLength: 1, maxLength: 500 }, parentId: positiveInteger, parentAlias: { type: "string", minLength: 1 } }, ["name"]) },
  { name: "taskitty_mindmap_list", description: "Read the workspace's Mind map (desktop Mind map view): every thought with id, title, body (notes), parent and position. format outline (default) prints an indented tree \"- #id title (x, y)\"; json returns the raw rows [{id, title, body?, parent_id?, x, y}] where x/y is the node's centre. Topics are thoughts without a parent; a map may hold several.", inputSchema: object({ format: { type: "string", enum: ["outline", "json"] }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_mindmap_add", description: "Add thoughts to the workspace's Mind map, a whole tree in one call. Give either one thought (title, body?, x?, y?, children?) or thoughts: [ ... ] for several; children nest to any depth. parentId puts them under an existing thought, otherwise each becomes a new topic. Leave x/y out and they are laid out like the view's Tidy button: a first topic at the map's centre with branches balanced left and right, a further topic below the map, new children below their parent's existing branches; thoughts below move down to make room and a tidy tree is tidied again, so a map built over several calls stays neat. Returns every created id in the same tree shape, so later calls can attach to them. Up to 500 thoughts per call; all or nothing.", inputSchema: object({ parentId: { ...positiveInteger, description: "Optional existing thought to add under." }, title: { type: "string", minLength: 1, maxLength: 500 }, body: { type: "string", maxLength: 20000 }, x: mindmapCoordinate, y: mindmapCoordinate, children: { type: "array", items: mindmapThought, description: "Sub-thoughts of the single thought given by title." }, thoughts: { type: "array", minItems: 1, items: mindmapThought, description: "Several thoughts (each with optional children); use instead of title/body/x/y/children." }, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_mindmap_update", description: "Edit one Mind map thought: title, body (null clears the notes), parentId (another thought's id moves it with its branch; null makes it a topic; a thought inside its own branch is refused) and/or position x+y (centre). Only given fields change.", inputSchema: object({ thoughtId: positiveInteger, title: { type: "string", minLength: 1, maxLength: 500 }, body: { type: ["string", "null"], maxLength: 20000 }, parentId: { type: ["integer", "null"], minimum: 1 }, x: mindmapCoordinate, y: mindmapCoordinate, workspace: requiredWorkspace }, ["thoughtId", "workspace"]) },
  { name: "taskitty_mindmap_remove", description: "Remove a Mind map thought. Like the view, its children move up to its parent (or become topics); recursive: true removes the whole branch instead. Returns the removed ids and the ones that moved up.", inputSchema: object({ thoughtId: positiveInteger, recursive: { type: "boolean" }, workspace: requiredWorkspace }, ["thoughtId", "workspace"]) },
  { name: "taskitty_mindmap_tidy", description: "Re-arrange the Mind map like the view's Tidy button: each topic keeps its place and its branches are spread left and right as a neat tree. rootId limits it to one topic's tree. Returns how many thoughts moved.", inputSchema: object({ rootId: positiveInteger, workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_flowchart_get", description: "Read the workspace's Flow Chart (desktop Flow chart view, one per workspace) as JSON {title, nodes, edges, groups} in the same shape taskitty_flowchart_save takes, so you can change it and save it back. Says so when none is saved yet (the view then shows its demo).", inputSchema: object({ workspace: requiredWorkspace }, ["workspace"]) },
  { name: "taskitty_flowchart_save", description: "Replace the workspace's Flow Chart with a new document (read it first with taskitty_flowchart_get to keep what is there). The document: nodes are 210x108 cards {id, title, subtitle?, details?, kind?, icon?, color?, x?, y?} (x/y = top-left corner); edges are arrows {from, to, label?, route? curve|orthogonal} from the right edge of one card to the left edge of another; groups are labelled frames {title, color?, nodeIds} fitted around nodes (or an explicit x, y, w, h). Nodes without x/y are laid out left to right in columns by their longest chain of incoming edges (300 px apart, rows 150 px, or 223 px when groups frame nodes), below any placed nodes, so a flow reads left to right; leave positions out unless you need a specific layout. Missing optional fields get the view's defaults. Everything is validated (unique ids, edges between existing nodes, #rrggbb colors, no unknown fields) and refused with the exact field when wrong; nothing is stored then. Example: {title: \"Unlocks\", nodes: [{id: 1, title: \"Play a match\", kind: \"Interface\"}, {id: 2, title: \"Level 5\", subtitle: \"Pistol\", kind: \"Worker\"}], edges: [{from: 1, to: 2, label: \"XP\"}], groups: [{title: \"PROGRESSION\", nodeIds: [1, 2]}]}.", inputSchema: object({ title: { type: "string", minLength: 1, maxLength: 500 }, nodes: { type: "array", maxItems: 500, items: flowNode }, edges: { type: "array", maxItems: 2000, items: flowEdge }, groups: { type: "array", maxItems: 100, items: flowGroup }, workspace: requiredWorkspace }, ["title", "nodes", "workspace"]) },
  { name: "blog_health", description: "Check that the Taskitty desktop automation API the urage-blog launcher talks to is reachable. Delegates to the urage-blog launcher; no workspace argument applies.", inputSchema: object({}) },
  { name: "blog_status", description: "Show the saved Blog Posts endpoint and whether Taskitty's vault holds the application password. No secret is ever returned.", inputSchema: object({}) },
  { name: "blog_posts", description: "List posts already on the saved Blog Posts endpoint through Taskitty's local API.", inputSchema: object({}) },
  { name: "blog_endpoint", description: "Point the Blog Posts studio at a different endpoint (saves it in Taskitty). Does not change credentials.", inputSchema: object({ endpoint: { type: "string", minLength: 1, description: "Absolute blog posts API endpoint, e.g. https://urage.net/api/posts." } }, ["endpoint"]) },
  { name: "blog_publish", description: "Publish a blog post using the credentials Taskitty already saved in its vault — never pass a password. Provide content or contentFile. Use dry_run to validate without publishing.", inputSchema: object({ title: { type: "string", minLength: 1, maxLength: 5000 }, content: { type: "string", minLength: 1, maxLength: 200000 }, contentFile: { type: "string", minLength: 1, description: "Optional absolute path to a file whose contents become the post body (use instead of content)." }, image: { type: "string", minLength: 1, description: "Optional image URL." }, date: { type: "string", minLength: 1, description: "Optional ISO date or timestamp." }, status: { type: "string", enum: ["public", "draft", "private"] }, dry_run: { type: "boolean" } }, ["title"]) },
  { name: "blog_post_get", description: "Show one blog post with its full content (drafts too), using the saved credentials.", inputSchema: object({ slug: { type: "string", minLength: 1, description: "The post slug, as listed by blog_posts." } }, ["slug"]) },
  { name: "blog_update", description: "Edit an existing blog post in place by slug: only the given fields change, the slug (URL) stays. Reads the post back to confirm. Use dry_run to see what would change.", inputSchema: object({ slug: { type: "string", minLength: 1, description: "The post slug, as listed by blog_posts." }, title: { type: "string", minLength: 1, maxLength: 5000 }, content: { type: "string", minLength: 1, maxLength: 200000 }, contentFile: { type: "string", minLength: 1, description: "Optional absolute path to a file whose contents become the new post body (use instead of content)." }, image: { type: "string", description: "Image URL (empty string removes it)." }, date: { type: "string", minLength: 1, description: "Optional ISO date or timestamp." }, status: { type: "string", enum: ["public", "draft", "private"] }, dry_run: { type: "boolean" } }, ["slug"]) },
  { name: "blog_trash", description: "Move a blog post to the bin (soft delete; it becomes a draft). blog_restore brings it back.", inputSchema: object({ slug: { type: "string", minLength: 1, description: "The post slug, as listed by blog_posts." } }, ["slug"]) },
  { name: "blog_restore", description: "Restore a blog post from the bin.", inputSchema: object({ slug: { type: "string", minLength: 1, description: "The post slug, as listed by blog_posts." } }, ["slug"]) },
  { name: "blog_upload_image", description: "Upload an image (.png, .jpg, .gif, .webp) to the blog site's media and return its URL, for a post's image or <img> tags in its content.", inputSchema: object({ file: { type: "string", minLength: 1, description: "Absolute path to the image file." } }, ["file"]) },
];

function requireText(value, label) { if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`); return value.trim(); }
function optionalText(value, label) { return value === undefined ? undefined : requireText(value, label); }
function positive(value, label) { const result = Number(value); if (!Number.isInteger(result) || result <= 0) throw new Error(`${label} must be a positive integer.`); return String(result); }
// Registry-level tools (health, workspace groups/creation) pass NO_WORKSPACE; every other call must name one.
const NO_WORKSPACE = Symbol("no workspace");
function workspaceArgs(value) { return value === NO_WORKSPACE ? [] : ["--workspace", requireText(value, "workspace")]; }
function isInside(directory, parent) {
  const relative = path.relative(parent, directory);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
function projectDirectoryForAbsolutePath(target) {
  for (let candidate = target; ; candidate = path.dirname(candidate)) {
    if (existsSync(path.join(candidate, "taskitty.json"))) return candidate;
    const parent = path.dirname(candidate);
    if (parent === candidate) return undefined;
  }
}
function safeOutputPath(value) {
  const requested = requireText(value, "outputDirectory");
  const target = path.resolve(projectDirectory, requested);
  const exportRootFor = (directory) => path.resolve(directory, memoryBankDirectory, "exports");
  if (isInside(target, exportRootFor(projectDirectory))) return { outputDirectory: target, projectDirectory };

  // A portable, globally installed MCP process is often started from the host
  // application's folder. An absolute project path can still identify its own
  // project without weakening the rule that exports stay in its memory bank.
  if (path.isAbsolute(requested)) {
    const outputProjectDirectory = projectDirectoryForAbsolutePath(target);
    if (outputProjectDirectory && isInside(target, exportRootFor(outputProjectDirectory))) {
      return { outputDirectory: target, projectDirectory: outputProjectDirectory };
    }
  }
  throw new Error(`outputDirectory must be inside a project's ${memoryBankDirectory}/exports directory. Use an absolute path when the MCP host is not started in that project.`);
}
// Graph exports may only write <project>/graphify-out/*.json (Graphify's own output folder), so an agent
// cannot use the tool to write files elsewhere on disk.
function safeGraphPath(value) {
  const requested = value === undefined ? path.join("graphify-out", "graph.json") : requireText(value, "out");
  const target = path.resolve(projectDirectory, requested);
  const owner = projectDirectoryForAbsolutePath(path.dirname(target));
  if (!owner || !isInside(target, path.join(owner, "graphify-out")) || path.extname(target).toLowerCase() !== ".json") {
    throw new Error("out must be a .json file inside a project's graphify-out directory (the project folder holds taskitty.json). Use an absolute path when the MCP host is not started in that project.");
  }
  return { out: target, projectDirectory: owner };
}
function runCli(action, args, workspace, cwd = projectDirectory) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [configuredCli, action, ...args, ...workspaceArgs(workspace)], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { const output = `${stdout}${stderr}`.trim(); code !== 0 ? reject(new Error(output || `Taskitty CLI exited with code ${code}.`)) : resolve(output || "Taskitty command completed."); });
  });
}
async function runSequence(steps, workspace) { const output = []; for (const [action, args] of steps) output.push(await runCli(action, args, workspace)); return output.join("\n"); }
// The launcher's own fallback port is stale, so feed it the same endpoint the rest of the project uses: an explicit
// override wins, then the project's taskitty.json apiBaseUrl, then the documented loopback default (38473).
function blogApiBase() {
  const override = (process.env.TASKITTY_API_BASE || process.env.TASKITTY_API_URL || "").trim();
  if (override) return override;
  try {
    const configured = JSON.parse(readFileSync(path.join(projectDirectory, "taskitty.json"), "utf8"))?.apiBaseUrl;
    if (typeof configured === "string" && configured.trim()) return configured.trim();
  } catch { /* Fall back to the documented default when taskitty.json is absent or malformed. */ }
  return "http://127.0.0.1:38473";
}
function runBlog(action, args) {
  if (!existsSync(blogCli)) throw new Error(`urage-blog launcher not found: ${blogCli}. Set URAGE_BLOG_CLI to urage-blog-launcher.cjs.`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [blogCli, action, ...args], { cwd: projectDirectory, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TASKITTY_API_BASE: blogApiBase() } });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { const output = `${stdout}${stderr}`.trim(); code !== 0 ? reject(new Error(output || `urage-blog launcher exited with code ${code}.`)) : resolve(output || "urage-blog command completed."); });
  });
}
// Finds a list by name, so the everyday calls don't need list ids looked up first.
async function listNamed(pattern, label, args) {
  const boardId = args.boardId !== undefined ? positive(args.boardId, "boardId") : (await runCli("boards", [], args.workspace)).match(/^\s*(\d+)\s/m)?.[1];
  if (!boardId) throw new Error("This workspace has no boards.");
  const lists = [...(await runCli("board", [boardId], args.workspace)).matchAll(/^\s*List:\s+(\d+)\s+(.+)$/gm)];
  const list = lists.find(([, , name]) => pattern.test(name.trim()));
  if (!list) throw new Error(`Board ${boardId} has no ${label} list.`);
  return list[1];
}
async function addTask(listId, args) {
  const created = await runCli("add", [listId, requireText(args.title, "title")], args.workspace);
  const taskId = created.match(/Created task id=(\d+)/)?.[1];
  if (!taskId) throw new Error(`Could not read the new task's id from: ${created}`);
  if (args.description !== undefined) await runCli("description", [taskId, requireText(args.description, "description")], args.workspace);
  return { taskId, created };
}
async function startWork(args) {
  const lines = []; let taskId = args.taskId !== undefined ? positive(args.taskId, "taskId") : undefined, created = false;
  if (!taskId) {
    const listId = await listNamed(/^doing$/i, "Doing", args), title = requireText(args.title, "title or taskId");
    const open = await runCli("list-tasks", [listId], args.workspace);
    // Lines read "Task 12: Title", with " — doing" after it once a state is set.
    taskId = [...open.matchAll(/^\s*Task (\d+): (.*)$/gm)].find(([, , name]) => name.trim() === title || name.trim().startsWith(`${title} — `))?.[1];
    if (taskId) lines.push(`Reusing task id=${taskId}, already in Doing.`);
    else {
      const added = await addTask(listId, args);
      taskId = added.taskId;
      created = true;
      lines.push(added.created);
    }
  }
  // A new task must end up with at least two tags (applyTags says so if not); an existing one gets any tagIds given.
  if (created) lines.push(await applyTags(taskId, args));
  else for (const tagId of args.tagIds || []) await runCli("tag-task", [taskId, positive(tagId, "tagIds")], args.workspace);
  lines.push(...(await applyMilestones(taskId, args, created)));
  lines.push(await runCli("doing", [taskId], args.workspace));
  const blockers = await openBlockers(taskId, args.workspace);
  if (blockers.length) lines.push(`Heads-up: task ${taskId} is still blocked by ${blockers.join("; ")}. Check with the user or finish those first.`);
  return [...lines, `Working on task id=${taskId}. Finish it with taskitty_finish_work.`].join("\n");
}
// Unfinished tasks that block `taskId` ("blocked by" links whose other end is not done).
async function openBlockers(taskId, workspace) {
  try {
    const output = await runCli("links", [taskId], workspace);
    return output.split("\n").map((line) => line.match(/^link=\d+\s+blocked by (#\d+ .*)$/)?.[1]).filter((hit) => hit && !/\((done|in trash)\)/.test(hit));
  } catch { return []; }
}
// Optional connections for a task just created: parentTaskId (this becomes its child) and
// blockedByTaskIds (each of those blocks it). Refusals are reported, not thrown: the task exists.
async function linkNewTask(taskId, args) {
  const steps = [];
  if (args.parentTaskId !== undefined) steps.push([positive(args.parentTaskId, "parentTaskId"), taskId, "parent"]);
  for (const blocker of args.blockedByTaskIds || []) steps.push([positive(blocker, "blockedByTaskIds"), taskId, "blocks"]);
  const lines = [];
  for (const [from, to, kind] of steps) {
    try { lines.push(await runCli("link", [from, to, kind], args.workspace)); }
    catch (error) { lines.push(`Link #${from} ${kind} #${to} not added: ${error.message}`); }
  }
  return lines;
}
async function finishWork(args) {
  const taskId = positive(args.taskId, "taskId"), verified = requireText(args.verified, "verified");
  const findings = [`Verified: ${verified}`, args.findings].filter((text) => text && String(text).trim()).join("\n");
  const flags = ["--findings", findings];
  for (const property of ["solution", "troubles", "todos", "other"]) if (args[property] && String(args[property]).trim()) flags.push(`--${property}`, args[property].trim());
  return `${await runCli("reflections", [taskId, ...flags], args.workspace)}\n${await runCli("done", [taskId], args.workspace)}`;
}
// Every new task gets tags: at least two, a type and an area. Applied right after creation; without any, the
// response says so, so the caller adds them (taskitty_set_task_tag).
async function applyTags(taskId, args) {
  const ids = args.tagIds || [];
  for (const tagId of ids) await runCli("tag-task", [taskId, positive(tagId, "tagIds")], args.workspace);
  if (ids.length >= 2) return `Tagged task ${taskId} with ${ids.length} tags.`;
  return `Task ${taskId} has ${ids.length ? "only one tag" : "no tags"}: add at least two (a type and an area) with taskitty_set_task_tag; taskitty_list_tags lists them.`;
}
// Milestones: link milestoneIds right after creation. A task left without a milestone in a workspace that
// has open milestones gets a hint, so the caller links it when it belongs to one.
async function applyMilestones(taskId, args, isNew) {
  const ids = args.milestoneIds || [];
  const lines = [];
  for (const id of ids) {
    try { lines.push(await runCli("milestone-task", [taskId, positive(id, "milestoneIds")], args.workspace)); }
    catch (error) { lines.push(`Milestone ${id} not linked: ${error.message}`); }
  }
  if (ids.length) return lines;
  try {
    if (!isNew && !/^\s*milestones: none/m.test(await runCli("task", [taskId], args.workspace))) return lines;
    const open = [...(await runCli("milestones", [], args.workspace)).matchAll(/^\s+(\d+)\s+\[ \] (.+?)\s{2}/gm)];
    if (open.length) lines.push(`Task ${taskId} has no milestone. If it belongs to one, link it with taskitty_set_task_milestone (open: ${open.slice(0, 8).map(([, id, name]) => `${id} ${name}`).join("; ")}${open.length > 8 ? "; …" : ""}).`);
  } catch { /* milestones are optional */ }
  return lines;
}
async function createMilestone(args) {
  const name = requireText(args.name, "name");
  let categoryId = args.categoryId !== undefined ? positive(args.categoryId, "categoryId") : undefined;
  const lines = [];
  if (categoryId === undefined) {
    const categoryName = requireText(args.categoryName, "categoryId or categoryName");
    const listing = await runCli("milestones", [], args.workspace);
    categoryId = [...listing.matchAll(/^Category: (\d+)\s+(.+)$/gm)].find(([, , n]) => n.trim().toLowerCase() === categoryName.trim().toLowerCase())?.[1];
    if (!categoryId) {
      const made = await runCli("create-milestone-category", [categoryName], args.workspace);
      categoryId = made.match(/id=(\d+)/)?.[1];
      if (!categoryId) throw new Error(`Could not read the new category's id from: ${made}`);
      lines.push(made);
    }
  }
  const cliArgs = [String(categoryId), name];
  if (args.dueDate !== undefined) cliArgs.push("--due", requireText(args.dueDate, "dueDate"));
  if (args.description !== undefined) cliArgs.push("--description", requireText(args.description, "description"));
  lines.push(await runCli("create-milestone", cliArgs, args.workspace));
  return lines.join("\n");
}
async function capture(args) {
  const name = { high: /^high/i, low: /^low/i }[args.priority] || /^normal/i;
  const added = await addTask(await listNamed(name, `${args.priority || "normal"} priority`, args), args);
  if (!added.taskId) return added.created;
  return [added.created, await applyTags(added.taskId, args), ...(await applyMilestones(added.taskId, args, true)), ...(await linkNewTask(added.taskId, args))].join("\n");
}
// Large payloads (mind map trees, flow chart documents) reach the launcher as a temporary JSON file: a whole
// document is too long for a Windows command line and would not survive its quoting.
async function runCliWithJson(action, payload, extraArgs, workspace) {
  const file = path.join(tmpdir(), `taskitty-${action}-${process.pid}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(payload), "utf8");
  try { return await runCli(action, ["--file", file, ...extraArgs], workspace); }
  finally { try { unlinkSync(file); } catch { /* already gone */ } }
}
function coordinatePair(args, label) {
  if ((args.x === undefined) !== (args.y === undefined)) throw new Error(`${label}: give x and y together, or neither.`);
  return args.x === undefined ? [] : ["--x", String(Number(args.x)), "--y", String(Number(args.y))];
}
async function mindmapAdd(args) {
  const single = ["title", "body", "x", "y", "children"].some((key) => args[key] !== undefined);
  if (single === (args.thoughts !== undefined)) throw new Error("Give either one thought (title, body?, x?, y?, children?) or thoughts: [...], not both.");
  coordinatePair(args, "thought");
  const thoughts = single ? [{ title: requireText(args.title, "title"), ...(args.body !== undefined ? { body: args.body } : {}), ...(args.x !== undefined ? { x: args.x, y: args.y } : {}), ...(args.children ? { children: args.children } : {}) }] : args.thoughts;
  if (!Array.isArray(thoughts) || !thoughts.length) throw new Error("thoughts must hold at least one thought.");
  const extra = args.parentId !== undefined ? ["--parent", positive(args.parentId, "parentId")] : [];
  return runCliWithJson("mindmap-add", { thoughts }, extra, args.workspace);
}
function mindmapUpdate(args) {
  const cliArgs = [positive(args.thoughtId, "thoughtId")];
  if (args.title !== undefined) cliArgs.push("--title", requireText(args.title, "title"));
  if (args.body === null || (typeof args.body === "string" && !args.body.trim())) cliArgs.push("--clear-body");
  else if (args.body !== undefined) cliArgs.push("--body", String(args.body));
  if (args.parentId === null) cliArgs.push("--topic");
  else if (args.parentId !== undefined) cliArgs.push("--parent", positive(args.parentId, "parentId"));
  cliArgs.push(...coordinatePair(args, "thoughtId"));
  if (cliArgs.length === 1) throw new Error("Provide at least one of title, body, parentId or x+y.");
  return runCli("mindmap-update", cliArgs, args.workspace);
}
function flowchartSave(args) {
  if (!Array.isArray(args.nodes) || !args.nodes.length) throw new Error("nodes must hold at least one node.");
  const document = { nodes: args.nodes, edges: args.edges || [], groups: args.groups || [] };
  return runCliWithJson("flowchart-save", { title: requireText(args.title, "title"), document }, [], args.workspace);
}
// Tasks already on a board whose titles share the most words with `query` (taskitty_find_tasks), every list searched.
const FIND_SKIP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "when", "not", "are", "was", "its", "all", "one", "out", "off", "too", "has", "via"]);
const findWords = (text) => [...new Set(String(text).toLowerCase().split(/[^a-z0-9À-ɏ]+/).filter((w) => w.length > 2 && !FIND_SKIP.has(w)))];
async function findTasks(args) {
  const words = findWords(requireText(args.query, "query"));
  if (!words.length) throw new Error("query needs at least one word of three letters or more.");
  const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
  const boards = args.boardId !== undefined ? [positive(args.boardId, "boardId")]
    : (await runCli("boards", [], args.workspace)).split(/\r?\n/).map((line) => line.match(/^\s*(\d+)\s/)?.[1]).filter(Boolean);
  const hits = [];
  for (const board of boards) {
    const lists = (await runCli("board", [String(board)], args.workspace)).split(/\r?\n/).map((line) => line.match(/^\s*List:\s*(\d+)\s+(.+)$/)).filter(Boolean);
    for (const [, listId, listName] of lists) {
      const tasks = (await runCli("list-tasks", [listId], args.workspace)).split(/\r?\n/).map((line) => line.match(/^\s*Task\s+(\d+):\s*(.+)$/)).filter(Boolean);
      for (const [, id, rest] of tasks) {
        const title = rest.replace(/\s+—\s+[a-z_, ]+$/i, "");
        const have = new Set(findWords(title));
        const score = words.filter((w) => have.has(w) || [...have].some((h) => h.length > 4 && w.length > 4 && (h.startsWith(w) || w.startsWith(h)))).length;
        if (score) hits.push({ id, board, list: listName.trim(), line: rest.trim(), score });
      }
    }
  }
  const need = Math.max(1, Math.ceil(words.length / 3));
  const best = hits.filter((h) => h.score >= need).sort((a, b) => b.score - a.score || b.id - a.id).slice(0, limit);
  if (!best.length) return `No task on the board matches "${args.query}" (searched ${words.join(", ")}). Nothing to reuse: create it.`;
  return [`${best.length} task(s) already on the board match "${args.query}" (best first). Open the likely ones with taskitty_get_task; if one is the same work, use it instead of creating a new task.`,
    ...best.map((h) => `  Task ${h.id} [board ${h.board} / ${h.list}] ${h.line}  (${h.score}/${words.length} words)`)].join("\n");
}
// An existing absolute project folder (repository root) for taskitty.json.
function projectFolder(value, label) {
  const folder = requireText(value, label);
  if (!path.isAbsolute(folder)) throw new Error(`${label} must be an absolute path to the project folder.`);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`${label} is not an existing folder: ${folder}`);
  return path.resolve(folder);
}
// A new project's setup in one call: its own workspace database, the "General" board from the default
// template, and the project's taskitty.json. Everything that could refuse the request is checked before
// the database is created, and each later step reports its own result.
async function createWorkspace(args) {
  const folder = args.projectDirectory === undefined ? undefined : projectFolder(args.projectDirectory, "projectDirectory");
  if (folder && existsSync(path.join(folder, "taskitty.json"))) throw new Error(`${path.join(folder, "taskitty.json")} already exists: this project is already linked to a workspace. Read it and use its databasePath instead of creating a new workspace.`);
  const cliArgs = [requireText(args.name, "name")];
  if (args.groupId !== undefined) cliArgs.push("--group-id", positive(args.groupId, "groupId"));
  if (args.groupAlias !== undefined) cliArgs.push("--group-alias", requireText(args.groupAlias, "groupAlias"));
  const created = await runCli("create-workspace", cliArgs, NO_WORKSPACE);
  const databasePath = created.match(/^Created workspace .* at (.+) \(alias=[^)]*\)/m)?.[1]?.trim();
  if (!databasePath) return `${created}\nCould not read the new database path; list it with taskitty_list_workspace_groups / the desktop Workspaces view before going on.`;
  const lines = [created, `databasePath: ${databasePath}`];
  if (args.generalBoard !== false) {
    try { lines.push(await runCli("create-board", ["General", "--template", "default"], databasePath)); }
    catch (error) { lines.push(`The "General" board was not set up: ${error.message}`); }
  }
  if (folder) {
    try { lines.push(await runCli("project-config", [folder], databasePath)); }
    catch (error) { lines.push(`taskitty.json was not written: ${error.message} Retry with taskitty_project_config.`); }
  }
  lines.push(`Next: pass ${databasePath} as workspace to taskitty_agent_context, then taskitty_start_work.`);
  return lines.join("\n");
}
async function call(name, args = {}) {
  switch (name) {
    case "taskitty_start_work": return startWork(args);
    case "taskitty_finish_work": return finishWork(args);
    case "taskitty_capture": return capture(args);
    case "taskitty_health": return runCli("health", [], NO_WORKSPACE);
    case "taskitty_list_boards": return runCli("boards", [], args.workspace);
    case "taskitty_get_board": return runCli("board", [positive(args.boardId, "boardId")], args.workspace);
    case "taskitty_list_tasks": return runCli("list-tasks", [positive(args.listId, "listId")], args.workspace);
    case "taskitty_find_tasks": return findTasks(args);
    case "taskitty_get_task": return runCli("task", [positive(args.taskId, "taskId")], args.workspace);
    case "taskitty_list_tags": return runCli("tags", [positive(args.boardId, "boardId")], args.workspace);
    case "taskitty_list_members": return runCli("members", [], args.workspace);
    case "taskitty_create_task": {
      const output = await runCli("add", [positive(args.listId, "listId"), requireText(args.title, "title")], args.workspace);
      const taskId = output.match(/Created task id=(\d+)/)?.[1];
      if (!taskId) return output;
      const described = args.description === undefined ? output : `${output}\n${await runCli("description", [taskId, requireText(args.description, "description")], args.workspace)}`;
      return [described, await applyTags(taskId, args), ...(await applyMilestones(taskId, args, true)), ...(await linkNewTask(taskId, args))].join("\n");
    }
    case "taskitty_update_task": {
      const taskId = positive(args.taskId, "taskId"); const steps = [];
      if (args.title !== undefined) steps.push(["rename", [taskId, requireText(args.title, "title")]]);
      if (args.description !== undefined) steps.push(["description", [taskId, requireText(args.description, "description")]]);
      if (args.startDate !== undefined) steps.push(["start-date", [taskId, requireText(args.startDate, "startDate")]]);
      if (args.dueDate !== undefined) steps.push(["due-date", [taskId, requireText(args.dueDate, "dueDate")]]);
      if (!steps.length) throw new Error("Provide at least one field to update.");
      return runSequence(steps, args.workspace);
    }
    case "taskitty_set_task_state": {
      const action = { doing: "doing", not_doing: "off_doing", done: "done", not_done: "undone", on_hold: "on_hold", not_on_hold: "off_on_hold" }[requireText(args.state, "state")];
      if (!action) throw new Error("state is invalid.");
      return runCli(action, [positive(args.taskId, "taskId")], args.workspace);
    }
    case "taskitty_list_milestones": return runCli("milestones", [], args.workspace);
    case "taskitty_set_task_milestone": return runCli(args.present === true ? "milestone-task" : "unmilestone-task", [positive(args.taskId, "taskId"), positive(args.milestoneId, "milestoneId")], args.workspace);
    case "taskitty_create_milestone": return createMilestone(args);
    case "taskitty_set_milestone_done": return runCli("milestone-done", [positive(args.milestoneId, "milestoneId"), args.done === false ? "false" : "true"], args.workspace);
    case "taskitty_set_task_tag": return runCli(args.present === true ? "tag-task" : "untag-task", [positive(args.taskId, "taskId"), positive(args.tagId, "tagId")], args.workspace);
    case "taskitty_move_task": {
      const cliArgs = [positive(args.taskId, "taskId"), positive(args.listId, "listId")];
      if (args.targetWorkspace !== undefined) cliArgs.push("--target-workspace", requireText(args.targetWorkspace, "targetWorkspace"));
      return runCli("move", cliArgs, args.workspace);
    }
    case "taskitty_move_list": {
      const cliArgs = [positive(args.listId, "listId"), positive(args.boardId, "boardId")];
      if (args.targetWorkspace !== undefined) cliArgs.push("--target-workspace", requireText(args.targetWorkspace, "targetWorkspace"));
      return runCli("move-list", cliArgs, args.workspace);
    }
    case "taskitty_move_board": {
      const cliArgs = [positive(args.boardId, "boardId"), "--target-workspace", requireText(args.targetWorkspace, "targetWorkspace")];
      return runCli("move-board", cliArgs, args.workspace);
    }
    case "taskitty_add_comment": return runCli("comment", [positive(args.taskId, "taskId"), requireText(args.message, "message")], args.workspace);
    case "taskitty_delete_comment": return runCli("delete_comment", [positive(args.commentId, "commentId")], args.workspace);
    case "taskitty_add_reflection": {
      const flags = [];
      for (const property of ["cause", "solution", "troubles", "findings", "todos", "other"]) { const value = args[property]; if (value === undefined || String(value).trim() === "") continue; flags.push(`--${property}`, requireText(value, property)); }
      if (args.createBlogPost === true) flags.push("--blog");
      if (args.createFollowUpTask === true) flags.push("--follow-up");
      return runCli("reflections", [positive(args.taskId, "taskId"), ...flags], args.workspace);
    }
    case "taskitty_export_board": {
      const exportTarget = safeOutputPath(args.outputDirectory);
      const cliArgs = [positive(args.boardId, "boardId"), "--out", exportTarget.outputDirectory];
      if (args.maxAgeDays !== undefined) cliArgs.push("--max-age-days", positive(args.maxAgeDays, "maxAgeDays"));
      if (args.limit !== undefined) cliArgs.push("--limit", positive(args.limit, "limit"));
      if (args.clean !== false) cliArgs.push("--clean");
      return runCli("export-markdown", cliArgs, args.workspace, exportTarget.projectDirectory);
    }
    case "taskitty_export_graph": {
      const target = safeGraphPath(args.out);
      const cliArgs = ["--out", target.out];
      if (args.boardIds?.length) cliArgs.push("--boards", args.boardIds.map((id) => positive(id, "boardIds")).join(","));
      if (args.tagIds?.length) cliArgs.push("--tags", args.tagIds.map((id) => positive(id, "tagIds")).join(","));
      if (args.from !== undefined) cliArgs.push("--from", requireText(args.from, "from"));
      if (args.to !== undefined) cliArgs.push("--to", requireText(args.to, "to"));
      if (args.includeDone === true) cliArgs.push("--include-done");
      if (args.linkedOnly === true) cliArgs.push("--linked-only");
      if (args.format !== undefined) cliArgs.push("--format", requireText(args.format, "format"));
      return runCli("graph-export", cliArgs, args.workspace, target.projectDirectory);
    }
    case "taskitty_list_task_links": return runCli("links", [positive(args.taskId, "taskId")], args.workspace);
    case "taskitty_link_tasks": {
      const kind = requireText(args.kind, "kind");
      if (!["blocks", "related", "parent", "follow_up"].includes(kind)) throw new Error("kind must be blocks, related, parent or follow_up.");
      return runCli("link", [positive(args.fromTaskId, "fromTaskId"), positive(args.toTaskId, "toTaskId"), kind], args.workspace);
    }
    case "taskitty_unlink_tasks": return runCli("unlink", [positive(args.linkId, "linkId")], args.workspace);
    case "taskitty_activity": {
      if (args.days !== undefined && (args.from !== undefined || args.to !== undefined)) throw new Error("Use either days or from/to, not both.");
      const cliArgs = [];
      if (args.days !== undefined) cliArgs.push("--days", positive(args.days, "days"));
      if (args.from !== undefined) cliArgs.push("--from", requireText(args.from, "from"));
      if (args.to !== undefined) cliArgs.push("--to", requireText(args.to, "to"));
      if (args.boardIds?.length) cliArgs.push("--boards", args.boardIds.map((id) => positive(id, "boardIds")).join(","));
      if (args.upcomingDays !== undefined) {
        if (!Number.isInteger(args.upcomingDays) || args.upcomingDays < 0) throw new Error("upcomingDays must be a non-negative integer.");
        cliArgs.push("--upcoming-days", String(args.upcomingDays));
      }
      return runCli("activity", cliArgs, args.workspace);
    }
    case "taskitty_release": {
      const cliArgs = [];
      if (args.version !== undefined) cliArgs.push("--version", requireText(args.version, "version"));
      if (args.boardId !== undefined) cliArgs.push("--board", String(positive(args.boardId, "boardId")));
      if (args.taskIds?.length) cliArgs.push("--tasks", args.taskIds.map((id) => positive(id, "taskIds")).join(","));
      if (args.released_datetime !== undefined) cliArgs.push("--date", requireText(args.released_datetime, "released_datetime"));
      if (args.dry_run === true) cliArgs.push("--dry-run");
      return runCli("release", cliArgs, args.workspace);
    }
    case "taskitty_agent_context": return runCli("agent-context", [], args.workspace);
    case "taskitty_update_agent_context": {
      // The text goes through a temporary file: a whole USER.md is too long for a command line on Windows.
      const target = requireText(args.target, "target");
      const file = path.join(tmpdir(), `taskitty-agent-context-${process.pid}-${Date.now()}.md`);
      writeFileSync(file, requireText(args.content, "content"), "utf8");
      try { return await runCli("agent-context-update", [target, "--file", file, ...(args.mode === "append" ? ["--append"] : [])], args.workspace); }
      finally { try { unlinkSync(file); } catch { /* already gone */ } }
    }
    case "taskitty_version": {
      return runCli("version", args.version === undefined ? [] : [requireText(args.version, "version")], args.workspace);
    }
    case "taskitty_generate_report": {
      const cliArgs = [requireText(args.kind, "kind")];
      if (args.boards?.length) cliArgs.push("--boards", args.boards.map((id) => positive(id, "boards")).join(","));
      if (args.tags?.length) cliArgs.push("--tags", args.tags.map((tag) => requireText(tag, "tags")).join(","));
      if (args.milestones?.length) cliArgs.push("--milestones", args.milestones.map((id) => positive(id, "milestones")).join(","));
      if (args.versions?.length) cliArgs.push("--versions", args.versions.map((version) => requireText(version, "versions")).join(","));
      if (args.from_date !== undefined) cliArgs.push("--from-date", requireText(args.from_date, "from_date"));
      if (args.to_date !== undefined) cliArgs.push("--to-date", requireText(args.to_date, "to_date"));
      if (args.includeUpcoming === true) cliArgs.push("--include-upcoming");
      if (args.includeHiddenCards === false) cliArgs.push("--exclude-hidden-cards");
      if (args.includeHiddenLists === false) cliArgs.push("--exclude-hidden-lists");
      if (args.preferDoneMessage === true) cliArgs.push("--prefer-done-message");
      return runCli("report-text", cliArgs, args.workspace);
    }

    case "taskitty_mindmap_list": return runCli("mindmap", args.format === "json" ? ["--json"] : [], args.workspace);
    case "taskitty_mindmap_add": return mindmapAdd(args);
    case "taskitty_mindmap_update": return mindmapUpdate(args);
    case "taskitty_mindmap_remove": return runCli("mindmap-remove", [positive(args.thoughtId, "thoughtId"), ...(args.recursive === true ? ["--recursive"] : [])], args.workspace);
    case "taskitty_mindmap_tidy": return runCli("mindmap-tidy", args.rootId !== undefined ? ["--root", positive(args.rootId, "rootId")] : [], args.workspace);
    case "taskitty_flowchart_get": return runCli("flowchart", [], args.workspace);
    case "taskitty_flowchart_save": return flowchartSave(args);
    case "taskitty_list_workspace_groups": return runCli("workspace-groups", [], NO_WORKSPACE);
    case "taskitty_create_workspace": return createWorkspace(args);
    case "taskitty_create_board": {
      const template = args.template === undefined ? "default" : requireText(args.template, "template");
      if (!["default", "empty"].includes(template)) throw new Error("template must be default or empty.");
      const cliArgs = [requireText(args.name, "name")];
      if (args.description !== undefined) cliArgs.push(requireText(args.description, "description"));
      return runCli("create-board", [...cliArgs, "--template", template], args.workspace);
    }
    case "taskitty_project_config": return runCli("project-config", [projectFolder(args.directory, "directory"), ...(args.replace === true ? ["--replace"] : [])], args.workspace);
    case "taskitty_create_workspace_group": {
      const cliArgs = [requireText(args.name, "name")];
      if (args.parentId !== undefined) cliArgs.push("--parent-id", positive(args.parentId, "parentId"));
      if (args.parentAlias !== undefined) cliArgs.push("--parent-alias", requireText(args.parentAlias, "parentAlias"));
      return runCli("create-group", cliArgs, NO_WORKSPACE);
    }
    case "blog_health": return runBlog("health", []);
    case "blog_status": return runBlog("status", []);
    case "blog_posts": return runBlog("posts", []);
    case "blog_endpoint": return runBlog("endpoint", ["--endpoint", requireText(args.endpoint, "endpoint")]);
    case "blog_publish": {
      const cliArgs = ["--title", requireText(args.title, "title")];
      if (args.content !== undefined) cliArgs.push("--content", requireText(args.content, "content"));
      if (args.contentFile !== undefined) cliArgs.push("--content-file", requireText(args.contentFile, "contentFile"));
      if (args.image !== undefined) cliArgs.push("--image", requireText(args.image, "image"));
      if (args.date !== undefined) cliArgs.push("--date", requireText(args.date, "date"));
      if (args.status !== undefined) cliArgs.push("--status", requireText(args.status, "status"));
      if (args.dry_run === true) cliArgs.push("--dry-run");
      return runBlog("publish", cliArgs);
    }
    case "blog_post_get": return runBlog("post", ["--slug", requireText(args.slug, "slug")]);
    case "blog_update": {
      const cliArgs = ["--slug", requireText(args.slug, "slug")];
      if (args.title !== undefined) cliArgs.push("--title", requireText(args.title, "title"));
      if (args.content !== undefined) cliArgs.push("--content", requireText(args.content, "content"));
      if (args.contentFile !== undefined) cliArgs.push("--content-file", requireText(args.contentFile, "contentFile"));
      if (args.image !== undefined) cliArgs.push("--image", String(args.image));
      if (args.date !== undefined) cliArgs.push("--date", requireText(args.date, "date"));
      if (args.status !== undefined) cliArgs.push("--status", requireText(args.status, "status"));
      if (args.dry_run === true) cliArgs.push("--dry-run");
      return runBlog("update", cliArgs);
    }
    case "blog_trash": return runBlog("trash", ["--slug", requireText(args.slug, "slug")]);
    case "blog_restore": return runBlog("restore", ["--slug", requireText(args.slug, "slug")]);
    case "blog_upload_image": return runBlog("upload-image", ["--file", requireText(args.file, "file")]);
    default: throw new Error(`Unknown MCP tool: ${name}`);
  }
}
function send(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function respond(id, value) { send({ jsonrpc: "2.0", id, result: value }); }
function fail(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }
async function handle(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") throw new Error("Expected a JSON-RPC 2.0 request.");
  if (message.method === "notifications/initialized") return;
  if (message.method === "initialize") return respond(message.id, { protocolVersion: message.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, instructions: `${newProjectInstructions} ${instructions}`, serverInfo: { name: "taskitty", version: "1.0.0" } });
  if (message.method === "ping") return respond(message.id, {});
  if (message.method === "tools/list") return respond(message.id, { tools });
  if (message.method === "tools/call") return respond(message.id, { content: [{ type: "text", text: String(await call(requireText(message.params?.name, "Tool name"), message.params?.arguments ?? {})) }] });
  fail(message.id ?? null, -32601, `Unsupported MCP method: ${message.method}`);
}
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message; try { message = JSON.parse(line); } catch { fail(null, -32700, "Invalid JSON-RPC message."); return; }
  handle(message).catch((error) => { const text = error instanceof Error ? error.message : "Taskitty MCP request failed."; if (message.id !== undefined) fail(message.id, -32000, text); else process.stderr.write(`${text}\n`); });
});
