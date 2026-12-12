#!/usr/bin/env node
// Taskitty local API launcher + task CLI (Windows / Linux / macOS).
//
// Self-contained release tooling: it drives an installed Taskitty build and
// needs neither this repository, Cargo, nor npm. Ship the whole taskitty CLI
// folder anywhere - beside the executables, in a PATH folder, or point at them
// once with `configure`. On Windows without Node/npm, run taskitty.bat instead;
// it executes taskitty.ps1 (same actions) using only PowerShell. Inside this
// repo: npm run taskitty:<action>.
//
// Server executable resolution order (`which` prints exactly what was tried):
//   1. TASKITTY_API_EXE - exe path or its folder
//   2. saved path file <dataDir>/api-server-path, written by `configure` and by
//      the desktop app when its Settings overlay starts the API
//   3. Windows: Taskitty's installer registry entry (Uninstall DisplayName) ->
//      InstallLocation / DisplayIcon folder - finds installed builds anywhere
//   4. next to this script, then one folder up (portable layout)
// A source pointing at a missing file is skipped and the search continues, so a
// stale saved path falls through to the installer registry automatically.
//
// Server lifecycle: start | stop | status | health | token | which
// Task CRUD is an HTTP-only client. It talks to the configured endpoint (default
// http://127.0.0.1:38473) and never resolves or launches an executable. `start`
// is the sole action that runs taskitty-api.
//
//   node <path>/.agents/skills/taskitty/scripts/taskitty-launcher.cjs start|stop|status|token
//   node <path>/.agents/skills/taskitty/scripts/taskitty-launcher.cjs boards | board <board_id>
//   node <path>/.agents/skills/taskitty/scripts/taskitty-launcher.cjs add <list_id> "Task name"
//   node <path>/.agents/skills/taskitty/scripts/taskitty-launcher.cjs report-text <progress|changelog|roadmap> [filters]
//   node <path>/.agents/skills/taskitty/scripts/taskitty-launcher.cjs project-config [directory] [--replace]
//   ... (run `help` for the full list)
//
// Workspace selection - task actions target one registered database:
//   --workspace <path>          explicit override, accepted anywhere on the command line
//   ./taskitty.json             project default: its "databasePath", read from the cwd
// Without either, the API's globally persisted active workspace is used.
// Board-scoped actions (board/tags/create-tag) require an explicit <board_id>:
// list them with `boards` and pick the one that documents this project's work.

'use strict';

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SCRIPT_DIR = __dirname;
const IS_WIN = process.platform === 'win32';

function dataDir() {
  const base = IS_WIN
    ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
  return path.join(base, 'taskitty');
}

const PID_FILE = path.join(dataDir(), 'api.pid');
const LOG_FILE = path.join(dataDir(), 'api-server.log');
const API_EXE_FILE = path.join(dataDir(), 'api-server-path');
const API_URL_FILE = path.join(dataDir(), 'api-server-url');
const TOKEN_FILE = path.join(dataDir(), 'api-token');
const EXE_NAME = IS_WIN ? 'taskitty-api.exe' : 'taskitty-api';

function normalizedApiUrl(value) {
  if (!value) return null;
  try {
    const endpoint = new URL(value.includes('://') ? value : `http://${value}`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return null;
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '');
    endpoint.search = '';
    endpoint.hash = '';
    return endpoint.toString().replace(/\/$/, '');
  } catch { return null; }
}

function readSavedApiUrl() {
  try { return fs.readFileSync(API_URL_FILE, 'utf8').trim(); } catch { return null; }
}

const API_URL = normalizedApiUrl(process.env.TASKITTY_API_URL)
  || normalizedApiUrl(readSavedApiUrl())
  || `http://127.0.0.1:${Number(process.env.TASKITTY_API_PORT || 38473)}`;
const ENDPOINT = new URL(API_URL);
const HOST = ENDPOINT.hostname;
const PORT = Number(ENDPOINT.port || (ENDPOINT.protocol === 'https:' ? 443 : 80));
const LOCAL_ENDPOINT = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

function fail(message) {
  console.error(`taskitty: ${message}`);
  process.exit(1);
}

function normalizedExePath(value) {
  if (!value) return null;
  const candidate = path.resolve(value);
  return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()
    ? path.join(candidate, EXE_NAME)
    : candidate;
}

function readSavedApiExe() {
  try { return fs.readFileSync(API_EXE_FILE, 'utf8').trim(); } catch { return null; }
}

// Windows: an installed Taskitty build registers a standard Uninstall entry; its
// InstallLocation (or the DisplayIcon folder) is where taskitty.exe and the API
// sidecar live. `reg query /f` filters on key names and value data, so only
// entries that mention "Taskitty" come back.
function registryInstallDirs() {
  if (!IS_WIN) return [];
  const dirs = [];
  for (const hive of ['HKLM', 'HKCU']) {
    const bases = [`SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall`];
    if (hive === 'HKLM') bases.push(`SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall`);
    for (const base of bases) {
      let out;
      try {
        out = execSync(`reg query "${hive}\\${base}" /s /f "Taskitty"`, { encoding: 'utf8' });
      } catch (e) {
        // Missing key or no match exits non-zero; captured stdout may still hold hits.
        out = e && e.stdout ? String(e.stdout) : '';
      }
      let entry = null;
      const flush = () => {
        if (entry && /taskitty/i.test(entry.DisplayName || '')) {
          const dir = (entry.InstallLocation || '').trim()
            || (entry.DisplayIcon ? path.dirname(String(entry.DisplayIcon).trim()) : '');
          if (dir) dirs.push(path.resolve(dir));
        }
        entry = null;
      };
      for (const raw of String(out).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (/^HKEY_/i.test(line)) { flush(); entry = {}; continue; }
        // Value row: "Name    REG_SZ    data" (name padded, then type and data).
        const m = line.match(/^(\S+)\s{2,}(REG_(?:SZ|EXPAND_SZ))\s+(.+)$/);
        if (m && entry) entry[m[1]] = m[3].trim();
      }
      flush();
    }
  }
  return [...new Set(dirs)];
}

// Ordered sources for the API executable; configuredApiExe() returns the first
// one that still points at an existing file.
function apiExeSources() {
  const sources = [
    { label: 'TASKITTY_API_EXE', value: process.env.TASKITTY_API_EXE || null },
    { label: `saved path ${API_EXE_FILE}`, value: readSavedApiExe() },
  ];
  for (const dir of registryInstallDirs()) sources.push({ label: `installer registry (${dir})`, value: dir, folderOnly: true });
  const up = path.dirname(SCRIPT_DIR);
  sources.push({ label: `beside this script (${SCRIPT_DIR})`, value: SCRIPT_DIR, folderOnly: true });
  if (up !== SCRIPT_DIR) sources.push({ label: `one folder up (${up})`, value: up, folderOnly: true });
  return sources;
}

function candidateFor(source) {
  const p = source.folderOnly ? path.join(source.value, EXE_NAME) : normalizedExePath(source.value);
  if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  return null;
}

function configuredApiExe() {
  for (const source of apiExeSources()) {
    const candidate = candidateFor(source);
    if (candidate) return { path: candidate, source: source.label };
  }
  return null;
}

function requireApiExe() {
  const found = configuredApiExe();
  if (found) return found;
  fail(`could not locate ${EXE_NAME}. Install Taskitty, set TASKITTY_API_EXE to its full path or folder, or run \`taskitty configure <path-to-${EXE_NAME}>\` once. Run \`taskitty which\` to see what was tried.`);
}

function cmdConfigure(args) {
  if (!args[0]) fail(`Usage: taskitty configure <path-to-${EXE_NAME}>`);
  const exe = normalizedExePath(args[0]);
  if (!exe || !fs.existsSync(exe) || !fs.statSync(exe).isFile()) {
    fail(`not a file: ${args[0]}`);
  }
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(API_EXE_FILE, `${exe}\n`, { mode: 0o600 });
  console.log(`Taskitty API executable configured: ${exe}`);
}

function cmdConfigureUrl(args) {
  if (!args[0]) fail('Usage: taskitty configure-url <http://hostname:port>');
  const endpoint = normalizedApiUrl(args[0]);
  if (!endpoint) fail(`not a valid HTTP API endpoint: ${args[0]}`);
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(API_URL_FILE, `${endpoint}\n`, { mode: 0o600 });
  console.log(`Taskitty API endpoint configured: ${endpoint}`);
}

function cmdWhich() {
  console.log(`Looking for ${EXE_NAME}:`);
  let resolved = null;
  for (const source of apiExeSources()) {
    if (!source.value) {
      console.log(`  [not set]   ${source.label}`);
      continue;
    }
    const candidate = candidateFor(source);
    if (candidate && !resolved) {
      resolved = { path: candidate, source: source.label };
      console.log(`  [resolved]  ${source.label} -> ${candidate}`);
      break;
    }
    console.log(`  [missing]   ${source.label}: ${source.value}`);
  }
  if (resolved) console.log(`Resolved via ${resolved.source}: ${resolved.path}`);
  else console.log(`Not found. Install Taskitty or run: taskitty configure <path-to-${EXE_NAME}>`);
}

function portOpen() {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: HOST, port: PORT });
    const finish = (value) => { if (!settled) { settled = true; try { socket.destroy(); } catch {} resolve(value); } };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    const timer = setTimeout(() => finish(false), 1000);
    if (timer.unref) timer.unref();
  });
}

function pidFromPortFile() {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { return null; }
}

function pidListeningOnPort() {
  // Fallback for servers started outside this launcher (e.g. by hand or the desktop app).
  try {
    if (IS_WIN) {
      const out = execSync(`netstat -ano | findstr :${PORT}`, { encoding: 'utf8' });
      for (const line of out.split(/\r?\n/)) {
        if (/LISTENING/i.test(line)) {
          const parts = line.trim().split(/\s+/);
          return Number(parts[parts.length - 1]) || null;
        }
      }
    } else {
      const out = execSync(`lsof -ti tcp:${PORT} -sTCP:LISTEN`, { encoding: 'utf8' }).trim();
      if (out) return Number(out.split('\n')[0]);
    }
  } catch { /* no listener or tool missing */ }
  return null;
}

function killTree(pid) {
  if (IS_WIN) {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
}

function waitForPort(open, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve) => {
    (async () => {
      for (;;) {
        if ((await portOpen()) === open) return resolve(true);
        if (Date.now() - started > timeoutMs) return resolve(false);
        await new Promise((r) => setTimeout(r, 2000));
      }
    })();
  });
}

// Helper: parse comma-separated integer ids from CLI args.
const ids = (v) => String(v).split(',').map((s) => Number(s.trim())).filter(Number.isInteger);

async function cmdStart() {
  if (!LOCAL_ENDPOINT) {
    fail(`start only launches a local sidecar; ${API_URL} is a remote endpoint. Start that API on its host, then use task commands normally.`);
  }
  if (await portOpen()) {
    console.log(`Taskitty API is already running at ${API_URL}`);
    return;
  }
  fs.mkdirSync(dataDir(), { recursive: true });
  const found = requireApiExe();
  const args = [];
  if (PORT !== 38473) args.push('--port', String(PORT));
  console.log(`Starting Taskitty API: ${found.path} [${found.source}]`);
  const logFd = fs.openSync(LOG_FILE, 'a');
  try { fs.appendFileSync(LOG_FILE, `\n--- started at ${new Date().toISOString()} ---\n`); } catch {}
  const child = spawn(found.path, args, { detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
  fs.closeSync(logFd); // the child holds its own inherited handles.
  try { fs.writeFileSync(PID_FILE, String(child.pid)); } catch {}
  child.unref();

  const startedAt = Date.now();
  let announced = startedAt;
  while (!(await portOpen())) {
    if (Date.now() - startedAt > 600_000) fail(`server did not come up within 10 minutes. Log: ${LOG_FILE}`);
    if (Date.now() - announced >= 30_000) { console.log('still starting...'); announced = Date.now(); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const pid = pidFromPortFile() || child.pid;
  console.log(`Taskitty API is running at ${API_URL}`);
  console.log(`PID: ${pid}   log: ${LOG_FILE}`);
}

async function cmdStop() {
  if (!LOCAL_ENDPOINT) fail(`stop only controls a local sidecar; ${API_URL} is remote. Stop it on its host.`);
  if (!(await portOpen())) {
    try { fs.unlinkSync(PID_FILE); } catch {}
    console.log('Taskitty API is not running.');
    return;
  }
  const pid = pidFromPortFile() || pidListeningOnPort();
  if (!pid) fail(`API is listening on ${PORT} but no PID was found. Stop it manually.`);
  killTree(pid);
  if (!(await waitForPort(false, 15_000))) {
    killTree(pid); // escalate once (Unix SIGTERM may be swallowed).
    if (!(await waitForPort(false, 10_000))) fail(`could not stop the API on ${HOST}:${PORT}. PID was ${pid}.`);
  }
  try { fs.unlinkSync(PID_FILE); } catch {}
  console.log('Taskitty API stopped.');
}

async function cmdStatus() {
  if (await portOpen()) {
    const pid = LOCAL_ENDPOINT ? pidFromPortFile() : null;
    console.log(`running at ${API_URL}${pid ? ` (PID ${pid})` : ''}`);
    return;
  }
  console.log('not running');
  process.exitCode = 1;
}

function cmdToken() {
  // Token is endpoint/client state. Do not execute the sidecar here: only the
  // explicit `start` action may launch taskitty-api.
  if (fs.existsSync(TOKEN_FILE)) {
    process.stdout.write(fs.readFileSync(TOKEN_FILE, 'utf8').trim() + '\n');
    return;
  }
  fail(`no token file at ${TOKEN_FILE}; start the API once or copy its token from Taskitty Settings.`);
}

// ---------------------------------------------------------------------------
// Task CRUD - thin HTTP client for the local API, which makes this script the
// cross-project way to manage tasks. taskitty.ps1 (same folder) stays available
// as a Node-free PowerShell equivalent on Windows; both read the same token
// file (<dataDir>/api-token) shared with the desktop settings overlay.
// ---------------------------------------------------------------------------

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    fail(`no token file at ${TOKEN_FILE} - run the \`token\` action (or open desktop settings) first.`);
  }
}

let cliWorkspace = null; // set from --workspace at dispatch time
let cliTargetWorkspace = null; // set from --target-workspace (move/move-list/move-board)

function extractWorkspaceFlag(argv) {
  // Accepts `--workspace <path>` or `--workspace=<path>` anywhere in argv and
  // strips it so command-specific argument validation sees only real args.
  // Also accepts `--target-workspace <path>` for cross-workspace moves, where
  // --workspace (or the project config) selects the SOURCE database.
  const args = [];
  let workspace = null;
  let targetWorkspace = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workspace') {
      if (!argv[i + 1]) fail('missing path after --workspace');
      workspace = argv[++i];
    } else if (argv[i].startsWith('--workspace=')) {
      const value = argv[i].slice('--workspace='.length);
      if (!value) fail('missing path for --workspace=');
      workspace = value;
    } else if (argv[i] === '--target-workspace') {
      if (!argv[i + 1]) fail('missing path after --target-workspace');
      targetWorkspace = argv[++i];
    } else if (argv[i].startsWith('--target-workspace=')) {
      const value = argv[i].slice('--target-workspace='.length);
      if (!value) fail('missing path for --target-workspace=');
      targetWorkspace = value;
    } else {
      args.push(argv[i]);
    }
  }
  return { args, workspace, targetWorkspace };
}

function resolveWorkspace() {
  // Precedence: explicit --workspace flag, then a project-local taskitty.json in
  // the cwd (so each repo declares which Taskitty DB documents its work), then
  // null - meaning "let the API use its active registered workspace".
  if (cliWorkspace) return cliWorkspace;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'taskitty.json'), 'utf8'));
    if (doc && typeof doc.databasePath === 'string' && doc.databasePath.trim()) return doc.databasePath.trim();
  } catch {}
  return null;
}

function configAuthorId() {
  // The project config's default author (member id), used to attribute tasks and comments
  // created by add/comment. Member ids are local to the workspace database, so an explicit
  // --workspace must never inherit another project's author.
  if (cliWorkspace) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'taskitty.json'), 'utf8'));
    const id = Number(doc && doc.authorId);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch { return null; }
}

function requireBoardId(explicit, usage) {
  if (explicit == null || String(explicit).trim() === '') fail(`Usage: taskitty ${usage} - a board_id is required (list them with \`boards\`)`);
  const id = Number(String(explicit).trim());
  if (!Number.isInteger(id)) fail(`${usage}: <board_id> must be a whole number`);
  return id;
}

async function api(method, p, body = null) {
  if (typeof fetch !== 'function') fail('task actions require Node 18+ for global fetch; lifecycle actions still work.');
  // Task actions are deliberately endpoint-only. This makes a client usable
  // against an already-running API by IP address/hostname and keeps executable
  // resolution exclusively inside `start`.
  if (!(await portOpen())) fail(`API not reachable at ${API_URL}; start it on that endpoint before running task commands.`);
  const workspace = resolveWorkspace();
  // An explicit body.workspace (registry-level actions like assign-group) always wins over the
  // project-config default, which only fills in a missing field.
  if (body && workspace && !('workspace' in body)) body = Object.assign({}, body, { workspace });

  let res;
  try {
    res = await fetch(`${API_URL}${p}`, {
      method,
      headers: Object.assign({ Authorization: `Bearer ${readToken()}` }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body === null ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    fail(`API not reachable at ${API_URL} (${e.message}) - start it on that endpoint first.`);
  }
  const text = await res.text();
  if (!res.ok) fail(`${method.toUpperCase()} ${p} failed: HTTP ${res.status} ${text}`.trim());
  try { return JSON.parse(text); } catch { return text; }
}

/// Like api() but returns null instead of exiting on an HTTP error (optional extras).
async function apiQuiet(method, p, body = null) {
  const workspace = resolveWorkspace();
  if (body && workspace && !('workspace' in body)) body = Object.assign({}, body, { workspace });
  const res = await fetch(`${API_URL}${p}`, {
    method,
    headers: Object.assign({ Authorization: `Bearer ${readToken()}` }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body === null ? undefined : JSON.stringify(body),
  });
  if (!res.ok) return null;
  return res.json();
}

async function cmdHealth() {
  const r = await api('GET', '/v1/health');
  console.log(`Health OK: ${r.ok} service=${r.service}`);
}

async function cmdBoards() {
  const boards = (await api('POST', '/v1/boards', {})) || [];
  for (const b of boards) console.log(`${b.id}  ${b.name}`);
}

async function cmdCreateBoard(args) {
  // --template default also creates the app's default lists (Done, Under Review, Doing, priority
  // lists, Ideas, On Hold, Cancelled) with Done/Doing/On Hold workflow routing and the default tags,
  // the same as the desktop's "Import default lists" + "Import default tags" presets. Every new id is
  // printed so callers never guess one.
  const usage = 'Usage: taskitty create-board "Board name" [description] [--template default]';
  const positional = []; let template;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--template') {
      if (args[++i] === undefined) fail(`${usage}
Missing name after --template`);
      template = String(args[i]).trim();
    } else if (a.startsWith('--')) fail(`${usage}
Unknown flag: ${a}`);
    else positional.push(a);
  }
  if (!positional[0] || positional.length > 2) fail(usage);
  const body = { name: payloadArg(positional[0]), description: positional[1] ? payloadArg(positional[1]) : undefined };
  if (template !== undefined) body.template = template;
  const r = await api('POST', '/v1/boards/create', body);
  console.log(`Created board id=${r.id}`);
  if (template === undefined || template === 'empty') return;
  // An older Taskitty API ignores the template field and makes an empty board: say so instead of
  // pretending the lists and tags exist.
  if (!Array.isArray(r.lists)) fail(`Board id=${r.id} was created EMPTY: the running Taskitty API does not support board templates yet. Update and restart Taskitty (desktop app or taskitty-api), then delete board ${r.id} and run this again.`);
  for (const l of r.lists) console.log(`  List: ${l.id}  ${l.name}`);
  for (const t of r.tags || []) console.log(`  Tag: ${t.id}  ${t.name}`);
  const w = r.workflow || {};
  console.log(`  Workflow routing: done -> list ${w.done_list_id}, doing -> list ${w.doing_list_id}, on hold -> list ${w.on_hold_list_id}`);
}

async function cmdCreateList(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty create-list <board_id> "List name"');
  const r = await api('POST', '/v1/lists', { board_id: Number(args[0]), name: payloadArg(args[1]) });
  console.log(`Created list id=${r.id}`);
}

async function cmdDeleteList(args) {
  if (!args[0]) fail('Usage: taskitty delete-list <list_id>');
  const r = await api('DELETE', `/v1/lists/${args[0]}`, {});
  console.log(`Deleted list id=${r.id}`);
}

async function cmdWorkspaceGroups() {
  // Registry-level listing of the named workspace groups (folders) with their stable aliases and
  // parents. No --workspace applies: this reads workspaces.json, not a database.
  const groups = (await api('POST', '/v1/workspace-groups', {})) || [];
  if (!groups.length) console.log('(no workspace groups)');
  for (const g of groups) {
    const parent = g.parent_id != null ? ` [parent=${g.parent_id}]` : '';
    console.log(`${g.id}  ${g.name} (alias=${g.alias})${parent}`);
  }
}

async function cmdCreateWorkspace(args) {
  // Creates + registers a new workflow database in Taskitty's data directory - the API equivalent
  // of the desktop "New workspace" action. Registry-level: --workspace does not apply here. The
  // optional group assignment takes an existing group by id or stable alias (mutually exclusive).
  const usage = 'Usage: taskitty create-workspace "name" [--group-id N | --group-alias X]';
  if (!args[0]) fail(usage);
  let groupId = null, groupAlias = null;
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--group-id') {
      if (args[++i] === undefined) fail(`${usage}\nMissing id after --group-id`);
      groupId = Number(String(args[i]).trim());
      if (!Number.isInteger(groupId) || groupId <= 0) fail(`${usage}\n--group-id must be a whole number`);
    } else if (a === '--group-alias') {
      if (args[++i] === undefined) fail(`${usage}\nMissing alias after --group-alias`);
      groupAlias = String(args[i]).trim();
    } else fail(`${usage}\nUnknown flag: ${a}`);
  }
  const body = { name: payloadArg(args[0]) };
  if (groupId !== null) body.group_id = groupId;
  if (groupAlias !== null) body.group_alias = groupAlias;
  const r = await api('POST', '/v1/workspaces/create', body);
  console.log(`Created workspace ${r.name} at ${r.path} (alias=${r.alias})${r.group_id != null ? ` in group ${r.group_id}` : ''}`);
}

async function cmdCreateGroup(args) {
  // Creates a named workspace group (folder) in the registry - the API equivalent of the desktop
  // "New folder" action. Registry-level: --workspace does not apply here. The optional parent is
  // an existing group by id or stable alias (mutually exclusive); omit both for top-level.
  const usage = 'Usage: taskitty create-group "name" [--parent-id N | --parent-alias X]';
  if (!args[0]) fail(usage);
  let parentId = null, parentAlias = null;
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--parent-id') {
      if (args[++i] === undefined) fail(`${usage}\nMissing id after --parent-id`);
      parentId = Number(String(args[i]).trim());
      if (!Number.isInteger(parentId) || parentId <= 0) fail(`${usage}\n--parent-id must be a whole number`);
    } else if (a === '--parent-alias') {
      if (args[++i] === undefined) fail(`${usage}\nMissing alias after --parent-alias`);
      parentAlias = String(args[i]).trim();
    } else fail(`${usage}\nUnknown flag: ${a}`);
  }
  const body = { name: payloadArg(args[0]) };
  if (parentId !== null) body.parent_id = parentId;
  if (parentAlias !== null) body.parent_alias = parentAlias;
  const r = await api('POST', '/v1/workspace-groups/create', body);
  console.log(`Created group id=${r.id} "${r.name}" (alias=${r.alias})${r.parent_id != null ? ` under group ${r.parent_id}` : ''}`);
}

async function cmdAssignGroup(args) {
  // Moves a registered workspace into (or out of) a named group - the API equivalent of dragging a
  // workspace onto a folder in the desktop Workspaces view. Registry-level: --workspace does not
  // apply here. The workspace is its registered path or stable alias; exactly one target is
  // accepted: --group-id N, --group-alias X (both resolve an existing group) or --ungroup.
  const usage = 'Usage: taskitty assign-group <path-or-alias> [--group-id N | --group-alias X] | --ungroup';
  if (!args[0]) fail(usage);
  let groupId = null, groupAlias = null, ungroup = false;
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--ungroup') ungroup = true;
    else if (a === '--group-id') {
      if (args[++i] === undefined) fail(`${usage}\nMissing id after --group-id`);
      groupId = Number(String(args[i]).trim());
      if (!Number.isInteger(groupId) || groupId <= 0) fail(`${usage}\n--group-id must be a whole number`);
    } else if (a === '--group-alias') {
      if (args[++i] === undefined) fail(`${usage}\nMissing alias after --group-alias`);
      groupAlias = String(args[i]).trim();
    } else fail(`${usage}\nUnknown flag: ${a}`);
  }
  const targets = [groupId !== null, groupAlias !== null, ungroup].filter(Boolean).length;
  if (targets !== 1) fail(`${usage}\nPass exactly one of --group-id / --group-alias / --ungroup`);
  const body = { workspace: String(args[0]).trim() };
  if (groupId !== null) body.group_id = groupId;
  if (groupAlias !== null) body.group_alias = groupAlias;
  if (ungroup) body.ungroup = true;
  const r = await api('POST', '/v1/workspaces/assign-group', body);
  // The handler answers with camelCase keys: { path, alias, groupId } (null when ungrouped).
  console.log(r.groupId != null
    ? `Assigned workspace ${r.path} (alias=${r.alias}) to group ${r.groupId}`
    : `Removed workspace ${r.path} (alias=${r.alias}) from its group`);
}

async function cmdProjectConfig(args) {
  // Writes taskitty.json into an existing project directory through the API. The workspace is
  // selected exactly like for other actions (--workspace flag, then ./taskitty.json in the cwd,
  // else the API's active workspace); replacing an existing config needs an explicit opt-in here
  // and in the request body so a stray call never clobbers a project's declared database.
  const usage = 'Usage: taskitty project-config [directory] [--replace] [--author-id <id>] [--author-name "name"]';
  let directory, replace = false, authorId, authorName;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--replace') replace = true;
    else if (a === '--author-id') {
      const id = Number(String(args[++i]).trim());
      if (!Number.isInteger(id) || id <= 0) fail(`${usage}: --author-id must be a positive whole number`);
      authorId = id;
    }
    else if (a === '--author-name') {
      if (args[i + 1] === undefined) fail(usage);
      authorName = String(args[++i]);
    }
    else if (a.startsWith('--')) fail(`${usage}\nUnknown flag: ${a}`);
    else if (directory !== undefined) fail(`${usage}: only one directory argument`);
    else directory = a;
  }
  const body = { directory: directory === undefined ? '.' : directory };
  if (replace) body.replace = true;
  if (authorId !== undefined) body.author_id = authorId;
  if (authorName !== undefined) body.author_name = authorName;
  const r = await api('POST', '/v1/project-config', body);
  console.log(`Project config saved: ${r.path}`);
}

async function cmdDeleteBoard(args) {
  if (!args[0]) fail('Usage: taskitty delete-board <board_id>');
  const r = await api('DELETE', `/v1/boards/${args[0]}`, {});
  console.log(`Deleted board id=${r.id}`);
}

async function cmdBoard(args) {
  const boardId = requireBoardId(args[0], 'board <board_id>');
  const r = await api('POST', `/v1/boards/${boardId}`, {});
  console.log(`Board: ${r.name} (id=${r.id})`);
  for (const l of r.lists || []) console.log(`  List: ${l.id}  ${l.name}`);
}

function payloadArg(value) {
  // `@path` reads a free-text payload from disk so embedded quotes/newlines survive
  // shell layers (npm run -> cmd.exe / Windows PowerShell native-arg mangling).
  if (!value.startsWith('@')) return value;
  const file = path.resolve(process.cwd(), value.slice(1));
  try { return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, ''); } catch (e) { fail(`could not read payload from ${file}: ${e.message}`); }
}

async function cmdAdd(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty add <list_id> "Task name"');
  const name = payloadArg(args[1]);
  const body = { list_id: Number(args[0]), name };
  const authorId = configAuthorId();
  if (authorId !== null) body.author_id = authorId;
  const r = await api('POST', '/v1/tasks', body);
  // added_datetime is stamped by the server; the API echoes it so the LLM can report
  // the creation time without a follow-up read of the task.
  console.log(`Created task id=${r.id}${authorId !== null ? ` (as member ${authorId})` : ''}${r.added_datetime ? ` added=${r.added_datetime}` : ''}`);
}

const FLAG_PATCHES = {
  done: ['done', true], undone: ['done', false],
  doing: ['doing', true], off_doing: ['doing', false],
  on_hold: ['on_hold', true], off_on_hold: ['on_hold', false],
};
const FLAG_LABELS = {
  done: 'done', undone: 'not done', doing: 'doing',
  off_doing: 'not doing', on_hold: 'on hold', off_on_hold: 'not on hold',
};

async function cmdFlag(action, args) {
  if (!args[0]) fail(`Usage: taskitty ${action} <task_id>`);
  const [field, value] = FLAG_PATCHES[action];
  const r = await api('PATCH', `/v1/tasks/${args[0]}`, { [field]: value });
  // done_datetime is stamped by the server (no request field supplies it); echo it so the
  // LLM can report the completion time without re-reading the task.
  console.log(`Marked task ${r.id ?? args[0]} as ${FLAG_LABELS[action]}${r.done_datetime ? ` done=${r.done_datetime}` : ''}`);
}

async function cmdRename(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty rename <task_id> "New name"');
  const name = payloadArg(args[1]);
  const r = await api('PATCH', `/v1/tasks/${args[0]}`, { name });
  console.log(`Renamed task ${r.id ?? args[0]} to '${name.slice(0, 80)}'`);
}

async function cmdDescription(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty description <task_id> "Markdown"');
  const description = payloadArg(args[1]);
  const r = await api('PATCH', `/v1/tasks/${args[0]}`, { description });
  console.log(`Set description for task ${r.id ?? args[0]}`);
}

async function setTaskDate(kind, action, args) {
  if (!args[0] || !args[1]) fail(`Usage: taskitty ${action} <task_id> "<ISO-8601 datetime>" | clear`);
  const value = String(args[1]).toLowerCase() === 'clear' ? '' : payloadArg(args[1]);
  const r = await api('PATCH', `/v1/tasks/${args[0]}`, { [`${kind}_datetime`]: value });
  console.log(value ? `Set ${kind} date for task ${r.id ?? args[0]} to ${value}` : `Cleared ${kind} date for task ${r.id ?? args[0]}`);
}

async function cmdStartDate(args) { await setTaskDate('start', 'start-date', args); }
async function cmdDueDate(args) { await setTaskDate('due', 'due-date', args); }

async function cmdListTasks(args) {
  if (!args[0]) fail('Usage: taskitty list-tasks <list_id>');
  const r = await api('POST', `/v1/lists/${args[0]}/tasks`, {});
  const tasks = r.tasks || [];
  console.log(`List ${r.id}: ${r.name} (${tasks.length}/${r.task_total ?? tasks.length} tasks)`);
  for (const t of tasks) {
    const flags = [t.done && 'done', t.doing && 'doing', t.on_hold && 'on hold'].filter(Boolean).join(', ');
    console.log(`  Task ${t.id}: ${t.name}${flags ? ` — ${flags}` : ''}`);
    if (t.start_datetime) console.log(`    start: ${t.start_datetime}`);
    if (t.due_datetime) console.log(`    due:   ${t.due_datetime}`);
  }
}

async function cmdDelete(args) {
  if (!args[0]) fail('Usage: taskitty delete <task_id>');
  await api('DELETE', `/v1/tasks/${args[0]}`, {});
  console.log(`Deleted task ${args[0]}`);
}

async function cmdExportMarkdown(args) {
  const usage = 'Usage: taskitty export-markdown <board_id> [--scope board|list|task] [--format lists|single] [--list-id N] [--task-id N] [--out file.md|dir/]\n' +
    '            filters (same semantics as the GUI): --tags id,id --members id,id --milestones id,id\n' +
    '            --versions v1,v2 --due any|overdue|today --hide-hidden\n' +
    '            freshness/size for LLM runs: --max-age-days N (cards active within N days) --limit N (per list, most recently active)\n' +
    '            --clean removes stale board-*.md/list-*.md/task-*.md files from the output dir before writing\n' +
    '            board scope defaults to --format lists (one list-<id>.md per visible list); use --out dir/ to write them, or --format single for one combined file.';
  let explicitBoard = null;
  const body = { scope: 'board', format: 'lists' };
  const filter = {};
  let outPath = null;
  let cleanBeforeWrite = false;
  const ids = (v) => String(v).split(',').map((s) => Number(s.trim())).filter(Number.isInteger);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^\d+$/.test(a.trim())) {
      if (explicitBoard !== null) fail(`${usage}\nonly one board id`);
      explicitBoard = a.trim();
    } else if (a === '--scope') {
      const v = String(args[++i] ?? '');
      if (!['board', 'list', 'task'].includes(v)) fail(`${usage}: --scope must be board, list or task`);
      body.scope = v;
    } else if (a === '--format') {
      const v = String(args[++i] ?? '');
      if (!['lists', 'single'].includes(v)) fail(`${usage}: --format must be lists or single`);
      body.format = v;
    } else if (a === '--list-id' && args[i + 1] !== undefined) body.list_id = Number(args[++i]);
    else if (a === '--task-id' && args[i + 1] !== undefined) body.task_id = Number(args[++i]);
    else if (a === '--tags' && args[i + 1] !== undefined) filter.tags = ids(args[++i]);
    else if (a === '--members' && args[i + 1] !== undefined) filter.members = ids(args[++i]);
    else if (a === '--milestones' && args[i + 1] !== undefined) filter.milestones = ids(args[++i]);
    else if (a === '--versions' && args[i + 1] !== undefined) filter.versions = String(args[++i]).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--due') {
      const v = String(args[++i] ?? '');
      if (!['any', 'overdue', 'today'].includes(v)) fail(`${usage}: --due must be any, overdue or today`);
      filter.due = v;
    } else if (a === '--hide-hidden') filter.hide_hidden = true;
    else if (a === '--max-age-days' && args[i + 1] !== undefined) {
      const v = Number(args[++i]);
      if (!Number.isInteger(v) || v < 1) fail(`${usage}: --max-age-days must be a positive integer`);
      filter.max_age_days = v;
    } else if (a === '--limit' && args[i + 1] !== undefined) {
      const v = Number(args[++i]);
      if (!Number.isInteger(v) || v < 1) fail(`${usage}: --limit must be a positive integer`);
      filter.limit = v;
    } else if (a === '--clean') cleanBeforeWrite = true;
    else if (a === '--out' && args[i + 1] !== undefined) outPath = path.resolve(process.cwd(), args[++i]);
    else fail(`${usage}\nUnknown argument: ${a}`);
  }
  const boardId = requireBoardId(explicitBoard, 'export-markdown <board_id>');
  body.board_id = boardId;
  if (Object.keys(filter).length > 0) body.filter = filter;
  const r = await api('POST', '/v1/export/markdown', body);
  // The API returns { files: [{ filename, markdown }] } — one entry per file.
  const files = Array.isArray(r.files) ? r.files : (r.markdown != null ? [{ filename: 'export.md', markdown: r.markdown }] : []);
  if (!files.length) fail(`export returned no files for board ${boardId}`);
  const normalize = (text) => (typeof text === 'string' && text.endsWith('\n') ? text : `${text}\n`);

  // Multi-file (per-list) export: write each file into an output directory.
  if (files.length > 1) {
    if (!outPath) fail(`${usage}\nmulti-file export needs --out <dir> to write the list files`);
    fs.mkdirSync(outPath, { recursive: true });
    let removedStale = 0;
    if (cleanBeforeWrite) {
      for (const entry of fs.readdirSync(outPath)) {
        const file = path.join(outPath, entry);
        if (!/^(board|list|task)-\d+\.md$/i.test(entry) || !fs.statSync(file).isFile()) continue;
        fs.rmSync(file);
        removedStale += 1;
      }
    }
    for (const f of files) {
      const target = path.join(outPath, f.filename || 'export.md');
      fs.writeFileSync(target, normalize(f.markdown));
      console.log(`Wrote ${path.basename(target)} (${f.markdown.length} chars)`);
    }
    console.log(`${files.length} list file(s) written to ${outPath}${removedStale ? ` (${removedStale} stale export file(s) removed)` : ''}`);
    return;
  }

  // Single-file export (board single, or list/task scope).
  const text = normalize(files[0].markdown);
  if (outPath) { fs.writeFileSync(outPath, text); console.log(`Wrote ${path.basename(outPath)} (${text.length} chars, scope=${body.scope}, format=${body.format})`); }
  else process.stdout.write(text);
}

// --- Connections graph and task links (task #341) ---------------------------------

const LINK_KINDS = ['blocks', 'related', 'parent', 'follow_up'];

async function cmdGraphExport(args) {
  const usage = 'Usage: taskitty graph-export [--boards id,id] [--tags id,id] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--include-done] [--linked-only] [--max-nodes N] [--format graphify|taskitty] [--out file.json]\n' +
    '            writes the workspace Connections graph; graphify (default) is Graphify node-link graph.json, default --out graphify-out/graph.json';
  // Malformed values fail loudly: `--boards abc` must not silently mean "all boards".
  const ids = (flag, v) => {
    const parts = String(v).split(',').map((x) => x.trim()).filter(Boolean);
    if (!parts.length || parts.some((x) => !/^\d+$/.test(x) || Number(x) <= 0)) fail(`${usage}\n${flag} takes positive ids separated by commas, got "${v}"`);
    return parts.map(Number);
  };
  const day = (flag, v) => {
    const text = String(v);
    const parsed = new Date(`${text}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) fail(`${usage}\n${flag} takes a date as YYYY-MM-DD, got "${text}"`);
    return text;
  };
  const filter = { hide_done: true };
  let format = 'graphify';
  let outPath = path.join('graphify-out', 'graph.json');
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--boards' && args[i + 1] !== undefined) filter.board_ids = ids(a, args[++i]);
    else if (a === '--tags' && args[i + 1] !== undefined) filter.tag_ids = ids(a, args[++i]);
    else if (a === '--from' && args[i + 1] !== undefined) filter.from = day(a, args[++i]);
    else if (a === '--to' && args[i + 1] !== undefined) filter.to = day(a, args[++i]);
    else if (a === '--include-done') filter.hide_done = false;
    else if (a === '--linked-only') filter.linked_only = true;
    else if (a === '--max-nodes' && args[i + 1] !== undefined) {
      const n = String(args[++i]);
      if (!/^\d+$/.test(n) || Number(n) <= 0) fail(`${usage}\n--max-nodes takes a positive whole number, got "${n}"`);
      filter.max_nodes = Number(n);
    }
    else if (a === '--format') {
      format = String(args[++i] ?? '');
      if (!['graphify', 'taskitty'].includes(format)) fail(`${usage}\n--format must be graphify or taskitty`);
    } else if (a === '--out' && args[i + 1] !== undefined) outPath = String(args[++i]);
    else fail(`${usage}\nunknown argument ${a}`);
  }
  const r = await api('POST', '/v1/graph', { filter, format });
  const dir = path.dirname(path.resolve(outPath));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(r, null, 2)}\n`);
  const nodes = (r.nodes || []).length;
  const links = (r.links || r.edges || []).length;
  const truncated = format === 'graphify' ? Boolean(r.graph && r.graph.truncated) : Boolean(r.truncated);
  console.log(`graph=${path.resolve(outPath)} format=${format} nodes=${nodes} links=${links} truncated=${truncated}`);
}

/// How a task link reads from the task it was listed for.
function describeLink(l) {
  if (l.kind === 'related') return 'related to';
  if (l.kind === 'blocks') return l.outgoing ? 'blocks' : 'blocked by';
  if (l.kind === 'parent') return l.outgoing ? 'parent of' : 'child of';
  return l.outgoing ? 'follow-up of' : 'has follow-up';
}

function linkState(l) {
  return `${l.other_done ? ' (done)' : ''}${l.other_trashed ? ' (in trash)' : ''}`;
}

async function cmdLinks(args) {
  if (!args[0]) fail('Usage: taskitty links <task_id>');
  const r = await api('POST', `/v1/tasks/${args[0]}/links`, {});
  const m = await api('POST', `/v1/tasks/${args[0]}/mentions`, {});
  const describe = describeLink;
  if (!r.links.length && !m.mentions.length && !m.mentioned_in.length) { console.log(`Task ${args[0]} has no links or mentions`); return; }
  for (const l of r.links) console.log(`link=${l.id}  ${describe(l)} #${l.other_id} ${l.other_name}${linkState(l)}`);
  for (const x of m.mentions) console.log(`mentions #${x.id} ${x.name}${x.done ? ' (done)' : ''}`);
  for (const x of m.mentioned_in) console.log(`mentioned in #${x.id} ${x.name}${x.done ? ' (done)' : ''}`);
}

async function cmdLink(args) {
  const usage = `Usage: taskitty link <from_task_id> <to_task_id> <${LINK_KINDS.join('|')}>  (from blocks / is parent of / is follow-up of to)`;
  if (args.length < 3) fail(usage);
  const kind = String(args[2]).toLowerCase();
  if (!LINK_KINDS.includes(kind)) fail(`${usage}\nunknown kind ${args[2]}`);
  const r = await api('POST', '/v1/links', { from: Number(args[0]), to: Number(args[1]), kind });
  console.log(`Linked id=${r.id}: #${r.from} ${kind} #${r.to}`);
}

async function cmdUnlink(args) {
  if (!args[0]) fail('Usage: taskitty unlink <link_id>  (ids come from `links <task_id>`)');
  await api('DELETE', `/v1/links/${args[0]}`, {});
  console.log(`Removed link ${args[0]}`);
}

async function cmdReportText(args) {
  const usage = 'Usage: taskitty report-text <progress|changelog|roadmap> [filters]\n' +
    '            --boards id,id --tags name,name --milestones id,id --versions v1,v2\n' +
    '            --from-date YYYY-MM-DD [--to-date YYYY-MM-DD] (inclusive start, exclusive end)\n' +
    '            --include-upcoming --exclude-hidden-cards --exclude-hidden-lists --prefer-done-message';
  const kind = String(args[0] || '').toLowerCase();
  if (!['progress', 'changelog', 'roadmap'].includes(kind)) fail(usage);
  const body = { kind };
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    const value = () => {
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) fail(`${usage}\nMissing value after ${flag}`);
      return args[++i];
    };
    if (flag === '--boards' || flag === '--milestones') {
      const values = value().split(',').map((part) => Number(part.trim()));
      if (!values.length || values.some((id) => !Number.isInteger(id) || id <= 0)) fail(`${usage}\n${flag} needs positive integer ids`);
      body[flag === '--boards' ? 'boards' : 'milestones'] = values;
    } else if (flag === '--tags' || flag === '--versions') {
      const values = value().split(',').map((part) => part.trim()).filter(Boolean);
      if (!values.length) fail(`${usage}\n${flag} needs at least one value`);
      body[flag === '--tags' ? 'tags' : 'versions'] = values;
    } else if (flag === '--from-date') body.date_from = value();
    else if (flag === '--to-date') body.date_to = value();
    else if (flag === '--include-upcoming') body.include_upcoming = true;
    else if (flag === '--exclude-hidden-cards') body.include_hidden_cards = false;
    else if (flag === '--exclude-hidden-lists') body.include_hidden_lists = false;
    else if (flag === '--prefer-done-message') body.prefer_done_message = true;
    else fail(`${usage}\nUnknown argument: ${flag}`);
  }
  if (body.date_from && body.date_to && body.date_from >= body.date_to) fail(`${usage}\n--to-date must be later than --from-date`);
  const response = await api('POST', '/v1/report/text', body);
  if (typeof response.text !== 'string') fail('report endpoint returned no text');
  process.stdout.write(response.text.endsWith('\n') ? response.text : `${response.text}\n`);
}

// A release version: MAJOR.MINOR.PATCH, optionally with the build's date and time as a fourth part (yyyymmddHHMMss),
// as a project that stamps its builds names them: 0.9.0, 0.11.0.20261208013000.
const RELEASE_VERSION = /^\d+\.\d+\.\d+(\.\d{14})?$/;

// Releases done tasks that aren't released yet: each gets a release date and the version it shipped in.
async function cmdRelease(args) {
  const usage = [
    'Usage: taskitty release [--version X.Y.Z[.yyyymmddHHMMss]] [--board <board_id>] [--tasks id,id] [--date <ISO datetime>] [--dry-run]',
    '            Every done, unreleased task (of the workspace, the board, or the given ids) gets released, a',
    '            released date (default now) and releasedInVersion (default the workspace version, see `version`).',
  ].join('\n');
  const body = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = () => {
      if (args[i + 1] === undefined || args[i + 1].startsWith('--')) fail(`${usage}
Missing value after ${flag}`);
      return args[++i];
    };
    if (flag === '--version') body.version = value().trim();
    else if (flag === '--board') { const id = Number(value()); if (!Number.isInteger(id) || id <= 0) fail(`${usage}
--board needs a positive id`); body.board_id = id; }
    else if (flag === '--tasks') {
      const ids = value().split(',').map((part) => Number(part.trim()));
      if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0)) fail(`${usage}
--tasks needs positive integer ids`);
      body.task_ids = ids;
    } else if (flag === '--date') body.released_datetime = value().trim();
    else if (flag === '--dry-run') body.dry_run = true;
    else fail(`${usage}
Unknown argument: ${flag}`);
  }
  if (body.version !== undefined && !RELEASE_VERSION.test(body.version)) fail(`${usage}
--version must be MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH.yyyymmddHHMMss, e.g. 0.9.0 or 0.11.0.20261208013000`);
  const r = await api('POST', '/v1/release', body);
  console.log(`${r.dry_run ? 'Would release' : 'Released'} ${r.count} task(s) as version ${r.version} at ${r.released_datetime}`);
  (r.tasks || []).forEach((t) => console.log(`  id=${t.id} board=${t.board_id} ${t.name}`));
}

// Shows the workspace's release version, or sets it.
async function cmdVersion(args) {
  const version = args[0] === undefined ? undefined : String(args[0]).trim();
  if (version !== undefined && !RELEASE_VERSION.test(version)) fail('Usage: taskitty version [X.Y.Z[.yyyymmddHHMMss]]  (shows the workspace version, or sets it; e.g. 0.9.0 or 0.11.0.20261208013000)');
  const r = await api('POST', '/v1/workspace/version', version === undefined ? {} : { version });
  console.log(`${version === undefined ? 'Workspace version' : 'Workspace version set to'} ${r.version}`);
}

// Prints the agent context every agent reads first: global SOUL.md and USER.md plus the
// workspace's project system prompt. Falls back to the global files on disk when the API is
// not reachable (or too old to know the endpoint); the project prompt then stays unknown.
async function cmdAgentContext() {
  const body = {};
  const workspace = resolveWorkspace();
  if (workspace) body.workspace = workspace;
  if (typeof fetch === 'function' && (await portOpen())) {
    try {
      const res = await fetch(`${API_URL}/v1/agent-context`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) { console.log((await res.json()).markdown); return; }
      if (res.status !== 404) fail(`POST /v1/agent-context failed: HTTP ${res.status} ${(await res.text()).trim()}`);
    } catch (e) { /* fall through to the files on disk */ }
  }
  const base = (process.env.TASKITTY_DATA_DIR || '').trim() || dataDir();
  const dir = path.join(base, 'agent-context');
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { return ''; } };
  const section = (title, text, empty) => `## ${title}\n\n${text || empty}\n`;
  console.log([
    '# Agent context\n\nRead and follow this before doing anything else. Where sections conflict, the project system prompt wins, then USER.md, then SOUL.md.\n',
    section('SOUL.md', read('SOUL.md'), '_Not written yet._'),
    section('USER.md', read('USER.md'), '_Not written yet._'),
    section('Project system prompt', '', '_Unavailable: the Taskitty API is not reachable or too old, so the workspace prompt could not be read._'),
  ].join('\n'));
}

// Rewrites one agent context document, or appends a note to it: `user` (USER.md), `soul` (SOUL.md) or `project`
// (the workspace's system prompt). The text comes from --file (what the MCP server uses, so long documents never hit
// the command-line limit) or --text. Without a reachable API that knows the endpoint, USER.md and SOUL.md are
// written straight to the files on disk, the same files the read fallback reads; the project prompt needs the API.
const AGENT_CONTEXT_TARGETS = ['user', 'soul', 'project'];
const AGENT_CONTEXT_FILES = { user: 'USER.md', soul: 'SOUL.md' };
const AGENT_CONTEXT_MAX_BYTES = 64 * 1024;
const AGENT_CONTEXT_UPDATE_USAGE = 'Usage: taskitty agent-context-update <user|soul|project> (--file <path> | --text <text>) [--append]\n' +
  '            replaces the whole document, or with --append adds the text as a bullet under "## Notes"';

// The same note format as the desktop app's (agent_context.rs append_note).
function appendAgentNote(document, note) {
  let out = document.replace(/\s+$/, '');
  if (!out.split('\n').some((line) => line.trim() === '## Notes')) out += (out ? '\n\n' : '') + '## Notes\n';
  return `${out}\n- ${note.trim().replace(/\n/g, ' ')}\n`;
}

async function cmdAgentContextUpdate(args) {
  const target = String(args[0] || '').trim().toLowerCase();
  if (!AGENT_CONTEXT_TARGETS.includes(target)) fail(AGENT_CONTEXT_UPDATE_USAGE);
  let text = null, append = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--append') append = true;
    else if (args[i] === '--file' && args[i + 1] !== undefined) text = fs.readFileSync(args[++i], 'utf8');
    else if (args[i] === '--text' && args[i + 1] !== undefined) text = args[++i];
    else fail(AGENT_CONTEXT_UPDATE_USAGE);
  }
  if (text === null) fail(AGENT_CONTEXT_UPDATE_USAGE);
  if (append && !text.trim()) fail('agent-context-update: the note is empty');
  if (Buffer.byteLength(text, 'utf8') > AGENT_CONTEXT_MAX_BYTES) fail(`agent-context-update: text is longer than ${AGENT_CONTEXT_MAX_BYTES / 1024} KB`);
  const body = { target, content: text, mode: append ? 'append' : 'replace' };
  const workspace = resolveWorkspace();
  if (workspace) body.workspace = workspace;
  if (typeof fetch === 'function' && (await portOpen())) {
    let res = null;
    try {
      res = await fetch(`${API_URL}/v1/agent-context/update`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) { /* fall through to the files on disk */ }
    if (res && res.ok) { const r = await res.json(); console.log(`Saved ${target} agent context (${r.bytes} bytes${append ? ', note appended' : ''}).`); return; }
    if (res && res.status !== 404) fail(`POST /v1/agent-context/update failed: HTTP ${res.status} ${(await res.text()).trim()}`);
  }
  if (target === 'project') fail('agent-context-update project: needs a running Taskitty app that knows /v1/agent-context/update (the project prompt lives in the workspace database).');
  const dir = path.join((process.env.TASKITTY_DATA_DIR || '').trim() || dataDir(), 'agent-context');
  const file = path.join(dir, AGENT_CONTEXT_FILES[target]);
  const current = (() => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } })();
  const next = append ? appendAgentNote(current, text) : (text.trim() ? `${text.trim()}\n` : '');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, next, 'utf8');
  console.log(`Saved ${target} agent context to ${file} (${Buffer.byteLength(next, 'utf8')} bytes${append ? ', note appended' : ''}; written on disk, the API was not reachable or too old).`);
}

// --- Activity (calendar view) -------------------------------------------------
// Groups every task in the workspace by local calendar day: what was finished,
// added, worked on (last activity) and scheduled (start/due) in the range, plus
// what is coming up next. Built client-side from the board/list endpoints, so it
// works against any API version that serves those.
const ACTIVITY_USAGE = 'Usage: taskitty activity [--days N | --from YYYY-MM-DD [--to YYYY-MM-DD]] [--boards id,id] [--upcoming-days N]\n' +
  '            --days N: the last N days including today (default 7; 1 = today, 2 = yesterday and today)\n' +
  '            --from/--to: inclusive local dates; --to defaults to today\n' +
  '            --upcoming-days N: also list start/due dates in the next N days after the range (default 7, 0 = off)';

function localDayKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseLocalDay(text, flag) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) fail(`${ACTIVITY_USAGE}\n${flag} must be YYYY-MM-DD`);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (localDayKey(d) !== m[0]) fail(`${ACTIVITY_USAGE}\n${flag} is not a real date: ${m[0]}`);
  return d;
}

function addDays(date, days) { const d = new Date(date); d.setDate(d.getDate() + days); return d; }

function parseActivityArgs(args) {
  const opts = { days: null, from: null, to: null, boards: null, upcomingDays: 7 };
  const positiveInt = (value, flag, allowZero = false) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < (allowZero ? 0 : 1)) fail(`${ACTIVITY_USAGE}\n${flag} must be a ${allowZero ? 'non-negative' : 'positive'} integer`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--days') opts.days = positiveInt(args[++i], '--days');
    else if (a === '--from') opts.from = parseLocalDay(args[++i], '--from');
    else if (a === '--to') opts.to = parseLocalDay(args[++i], '--to');
    else if (a === '--boards') opts.boards = String(args[++i] ?? '').split(',').map((s) => positiveInt(s.trim(), '--boards'));
    else if (a === '--upcoming-days') opts.upcomingDays = positiveInt(args[++i], '--upcoming-days', true);
    else fail(`${ACTIVITY_USAGE}\nUnknown argument: ${a}`);
  }
  if (opts.days !== null && (opts.from || opts.to)) fail(`${ACTIVITY_USAGE}\nuse either --days or --from/--to, not both`);
  const today = parseLocalDay(localDayKey(new Date()), 'today');
  const to = opts.to || today;
  const from = opts.from || addDays(to, -((opts.days ?? 7) - 1));
  if (from > to) fail(`${ACTIVITY_USAGE}\n--from is after --to`);
  return { from: localDayKey(from), to: localDayKey(to), upcomingTo: localDayKey(addDays(to, opts.upcomingDays)), upcomingDays: opts.upcomingDays, boards: opts.boards };
}

async function collectWorkspaceTasks(boardFilter) {
  const boards = (await api('POST', '/v1/boards', {})) || [];
  const selected = boardFilter ? boards.filter((b) => boardFilter.includes(b.id)) : boards;
  if (boardFilter) for (const id of boardFilter) if (!boards.some((b) => b.id === id)) fail(`activity: board ${id} does not exist in this workspace`);
  const tasks = [];
  for (const b of selected) {
    const board = await api('POST', `/v1/boards/${b.id}`, {});
    for (const list of board.lists || []) {
      const page = await api('POST', `/v1/lists/${list.id}/tasks`, {});
      for (const t of page.tasks || []) tasks.push({ ...t, boardName: board.name, listName: list.name });
    }
  }
  return tasks;
}

function activityEvents(task, range) {
  // One task can show up under several days and kinds; a task's last activity is only
  // reported on a day it was not already added or finished, so a day reads as real work.
  const events = [];
  const push = (kind, value) => { const day = localDayKey(value); if (day && day >= range.from && day <= range.upcomingTo) events.push({ day, kind, at: value }); };
  if (task.done_datetime) push('done', task.done_datetime);
  if (task.added_datetime) push('added', task.added_datetime);
  if (task.start_datetime && !task.done) push('starts', task.start_datetime);
  if (task.due_datetime && !task.done) push('due', task.due_datetime);
  if (task.last_activity_datetime) {
    const day = localDayKey(task.last_activity_datetime);
    if (day && !events.some((e) => e.day === day && (e.kind === 'done' || e.kind === 'added'))) push('worked on', task.last_activity_datetime);
  }
  // Past-range days only get past events; days after the range only get scheduled ones.
  return events.filter((e) => e.day <= range.to || e.kind === 'starts' || e.kind === 'due');
}

async function cmdActivity(args) {
  const range = parseActivityArgs(args);
  const tasks = await collectWorkspaceTasks(range.boards);
  const byDay = new Map();
  for (const task of tasks) {
    for (const e of activityEvents(task, range)) {
      if (!byDay.has(e.day)) byDay.set(e.day, []);
      byDay.get(e.day).push({ ...e, task });
    }
  }
  const order = ['done', 'worked on', 'added', 'starts', 'due'];
  const time = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const weekday = (day) => parseLocalDay(day, 'day').toLocaleDateString('en-GB', { weekday: 'short' });
  const today = localDayKey(new Date());
  const label = (day) => (day === today ? ' (today)' : day === localDayKey(addDays(parseLocalDay(today, 'today'), -1)) ? ' (yesterday)' : '');
  const render = (days) => {
    for (const day of days) {
      console.log(`\n## ${day} ${weekday(day)}${label(day)}`);
      const events = byDay.get(day).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || String(a.at).localeCompare(String(b.at)));
      for (const kind of order) {
        const group = events.filter((e) => e.kind === kind);
        if (!group.length) continue;
        console.log(`${kind} (${group.length}):`);
        for (const e of group) {
          const t = e.task;
          const state = t.done ? 'done' : t.doing ? 'doing' : t.on_hold ? 'on hold' : t.listName;
          console.log(`  ${time(e.at)}  #${t.id} ${excerpt(t.name, 140)}  [${t.boardName} / ${state}]`);
        }
      }
    }
  };
  const days = [...byDay.keys()].sort();
  const past = days.filter((d) => d <= range.to);
  const upcoming = days.filter((d) => d > range.to);
  const boardsNote = range.boards ? ` boards ${range.boards.join(',')}` : ' all boards';
  console.log(`# Activity ${range.from} to ${range.to} (local time,${boardsNote}, ${tasks.length} tasks scanned)`);
  const count = (kind) => past.reduce((n, d) => n + byDay.get(d).filter((e) => e.kind === kind).length, 0);
  console.log(`Summary: ${count('done')} done, ${count('worked on')} worked on, ${count('added')} added, ${count('starts') + count('due')} scheduled`);
  if (!past.length) console.log('\nNo activity in this range.');
  render(past);
  const overdue = tasks.filter((t) => !t.done && t.due_datetime && localDayKey(t.due_datetime) && localDayKey(t.due_datetime) < today)
    .sort((a, b) => String(a.due_datetime).localeCompare(String(b.due_datetime)));
  if (overdue.length) {
    console.log(`
# Overdue (${overdue.length}, not done)`);
    for (const t of overdue) console.log(`  due ${localDayKey(t.due_datetime)}  #${t.id} ${excerpt(t.name, 140)}  [${t.boardName} / ${t.listName}]`);
  }
  if (range.upcomingDays > 0) {
    console.log(`\n# Upcoming (next ${range.upcomingDays} days, until ${range.upcomingTo})`);
    if (!upcoming.length) console.log('Nothing scheduled.');
    render(upcoming);
  }
}

async function cmdDeleteMarkdown(args) {
  const usage = 'Usage: taskitty delete-markdown ["<board_id>"] [--out <path>]\n' +
    'Deletes all markdown export files for the specified board, or all boards if no board_id is given.\n' +
    'The default root folder for markdown exports is ./markdown-exports in the current working directory, but can be overridden with --out <path>.';
  let explicitBoard = null;
  let outPath = path.resolve(process.cwd(), 'markdown-exports');
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^\d+$/.test(a.trim())) {
      if (explicitBoard !== null) fail(`${usage}\nonly one board id`);
      explicitBoard = a.trim();
    } else if (a === '--out' && args[i + 1] !== undefined) outPath = path.resolve(process.cwd(), args[++i]);
    else {
      fail(`${usage}\nUnknown argument: ${a}`);
    }
  }
  const root = explicitBoard ? path.join(outPath, explicitBoard) : outPath;
  if (!fs.existsSync(root)) { console.log(`Nothing to delete: ${root} does not exist`); return; }
  let filesDeleted = 0;
  let dirsRemoved = 0;
  const sweep = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        sweep(full);
        if (fs.readdirSync(full).length === 0) { fs.rmdirSync(full); dirsRemoved += 1; }
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        fs.unlinkSync(full); filesDeleted += 1;
      }
    }
  };
  sweep(root);
  console.log(`Deleted ${filesDeleted} markdown file(s) and ${dirsRemoved} folder(s) under ${root}`);
}

function excerpt(value, max) {
  const s = String(value ?? '').trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

async function cmdTask(args) {
  if (!args[0]) fail('Usage: taskitty task <task_id>');
  const r = await api('POST', `/v1/tasks/${args[0]}`, {});
  const t = r.task || {};
  const flags = [t.done && 'done', t.doing && 'doing', t.on_hold && 'on hold'].filter(Boolean).join(', ');
  console.log(`Task ${r.id}: ${t.name} (list "${r.list_name}", board ${r.board_id})${flags ? ` — ${flags}` : ''}`);
  if (t.description) console.log(`  description: ${excerpt(t.description, 200)}`);
  if (t.start_datetime) console.log(`  start: ${t.start_datetime}`);
  if (t.due_datetime) console.log(`  due:   ${t.due_datetime}`);
  const tagNames = (t.tags || []).map((x) => x.name).join(', ');
  if (tagNames) console.log(`  tags: ${tagNames}`);
  const memberNames = (t.members || []).map((x) => x.name).join(', ');
  if (memberNames) console.log(`  members: ${memberNames}`);
  const milestoneNames = (t.milestones || []).map((x) => `${x.id} ${x.name}${x.done ? ' (done)' : ''}`).join(', ');
  console.log(`  milestones: ${milestoneNames || 'none (link one with milestone-task if the task belongs to a milestone)'}`);
  // Connections (task links and #tk:task mentions), so a task read shows its blockers too.
  // Older API builds without the routes simply print nothing here.
  try {
    const links = await apiQuiet('POST', `/v1/tasks/${r.id}/links`, {});
    for (const l of (links && links.links) || []) console.log(`  link ${l.id}: ${describeLink(l)} #${l.other_id} ${l.other_name}${linkState(l)}`);
    const mentions = await apiQuiet('POST', `/v1/tasks/${r.id}/mentions`, {});
    for (const x of (mentions && mentions.mentions) || []) console.log(`  mentions #${x.id} ${x.name}${x.done ? ' (done)' : ''}`);
    for (const x of (mentions && mentions.mentioned_in) || []) console.log(`  mentioned in #${x.id} ${x.name}${x.done ? ' (done)' : ''}`);
  } catch {}
  for (const c of t.comments || []) {
    const author = c.author_name ? ` by ${c.author_name}` : '';
    console.log(`  Comment ${c.id}[${c.added_datetime}]${author}${c.edited_datetime && c.edited_datetime !== c.added_datetime ? ' (edited)' : ''}`);
    for (const line of excerpt(c.message, 500).split('\n')) console.log(`    ${line}`);
  }
}

async function cmdComment(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty comment <task_id> "text" (or @file)');
  const message = payloadArg(args[1]);
  const body = { message };
  const authorId = configAuthorId();
  if (authorId !== null) body.author_id = authorId;
  const r = await api('POST', `/v1/tasks/${args[0]}/comments`, body);
  console.log(`Added comment id=${r.id} on task ${args[0]}${authorId !== null ? ` (as member ${authorId})` : ''}`);
}

async function cmdReflections(args) {
  // Structured finishing comment - the desktop Reflections panel through the API. Filled
  // sections are composed in fixed order into "Title: text" lines on one card comment;
  // --blog / --follow-up mirror the panel's side effects (draft note, follow-up card).
  const usage = 'Usage: taskitty reflections <task_id> [--cause "text"] [--solution "text"] [--troubles "text"] [--findings "text"] [--todos "text"] [--other "text"] [--blog] [--follow-up]';
  if (!args[0]) fail(usage);
  const sections = { cause: null, solution: null, troubles: null, findings: null, todos: null, other: null };
  let blog = false;
  let followUp = false;
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--blog') blog = true;
    else if (a === '--follow-up') followUp = true;
    else if (Object.prototype.hasOwnProperty.call(sections, a.slice(2))) {
      if (args[i + 1] === undefined) fail(`${usage}\nMissing text after ${a} (inline or @file)`);
      sections[a.slice(2)] = payloadArg(args[++i]);
    } else fail(`${usage}\nUnknown flag: ${a}`);
  }
  const body = {};
  for (const [key, value] of Object.entries(sections)) if (value !== null) body[key] = value;
  if (blog) body.create_blog_post = true;
  if (followUp) body.create_follow_up_task = true;
  const authorId = configAuthorId();
  if (authorId !== null) body.author_id = authorId;
  const r = await api('POST', `/v1/tasks/${args[0]}/reflections`, body);
  const todosPart = Array.isArray(r.todo_task_ids) && r.todo_task_ids.length > 0 ? ` (todo tasks ${r.todo_task_ids.join(', ')})` : '';
  console.log(`Saved finishing comment id=${r.comment_id} on task ${args[0]}${r.follow_up_task_id ? ` (follow-up task ${r.follow_up_task_id})` : ''}${todosPart}${r.blog_note_id ? ` (blog draft note ${r.blog_note_id})` : ''}`);
}

async function cmdEditComment(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty edit_comment <comment_id> "new text" (or @file)');
  const message = payloadArg(args[1]);
  await api('PATCH', `/v1/comments/${args[0]}`, { message });
  console.log(`Edited comment ${args[0]}`);
}

async function cmdDeleteComment(args) {
  if (!args[0]) fail('Usage: taskitty delete_comment <comment_id>');
  await api('DELETE', `/v1/comments/${args[0]}`, {});
  console.log(`Deleted comment ${args[0]}`);
}
async function cmdAttach(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty attach <task_id> <file>');
  const file = path.resolve(process.cwd(), args[1]);
  let data;
  try { data = fs.readFileSync(file); } catch (e) { fail(`could not read attachment ${file}: ${e.message}`); }
  const r = await api('POST', `/v1/tasks/${args[0]}/attachments`, { name: path.basename(file), data_base64: data.toString('base64') });
  console.log(`Attached ${path.basename(file)} as cover attachment id=${r.attachment_id} on task ${args[0]}`);
}
async function cmdCommentAttach(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty comment-attach <comment_id> <file>');
  const file = path.resolve(process.cwd(), args[1]);
  let data;
  try { data = fs.readFileSync(file); } catch (e) { fail(`could not read attachment ${file}: ${e.message}`); }
  const r = await api('POST', `/v1/comments/${args[0]}/attachments`, { name: path.basename(file), data_base64: data.toString('base64') });
  console.log(`Attached ${path.basename(file)} as attachment id=${r.attachment_id} on comment ${args[0]}`);
}
async function cmdTags(args) { const boardId = requireBoardId(args[0], 'tags <board_id>'); for (const tag of await api('POST', `/v1/boards/${boardId}/tags`, {})) console.log(`${tag.id}  ${tag.name}`); }
async function cmdCreateTag(args) { if (!args[1]) fail('Usage: taskitty create-tag "<board_id>" "name" [color]'); const boardId = requireBoardId(args[0], 'create-tag "<board_id>" "name" [color]'); const r = await api('POST', '/v1/tags', { board_id:boardId, name:payloadArg(args[1]), color:args[2] }); console.log(`Created tag id=${r.id} on board ${boardId}`); }
async function cmdMove(args) { if (!args[0] || !args[1]) fail('Usage: taskitty move <task_id> <list_id> [--target-workspace <path>]'); const body = { list_id:Number(args[1]) }; if (cliTargetWorkspace) body.target_workspace = cliTargetWorkspace; const r = await api('POST', `/v1/tasks/${args[0]}/move`, body); console.log(`${cliTargetWorkspace ? `Moved task ${r.id} to list ${r.listId} in workspace ${cliTargetWorkspace}` : `Moved task ${r.id} to list ${r.listId}`}${r.done_datetime ? ` done=${r.done_datetime}` : ''}`); }
async function cmdMoveList(args) { if (!args[0] || !args[1]) fail('Usage: taskitty move-list <list_id> <board_id> [--target-workspace <path>]'); const body = { board_id:Number(args[1]) }; if (cliTargetWorkspace) body.target_workspace = cliTargetWorkspace; const r = await api('POST', `/v1/lists/${args[0]}/move`, body); console.log(cliTargetWorkspace ? `Moved list ${r.id} to board ${r.boardId} in workspace ${cliTargetWorkspace}` : `Moved list ${r.id} to board ${r.boardId}`); }
async function cmdMoveBoard(args) { if (!args[0]) fail('Usage: taskitty move-board <board_id> --target-workspace <path>'); if (!cliTargetWorkspace) fail('move-board requires --target-workspace <path> (cross-workspace only; same-workspace board moves are not supported by the API)'); const r = await api('POST', `/v1/boards/${args[0]}/move`, { target_workspace: cliTargetWorkspace }); console.log(`Moved board ${r.id} to workspace ${cliTargetWorkspace}`); }
async function cmdTagTask(args) { if (!args[0] || !args[1]) fail('Usage: taskitty tag-task <task_id> <tag_id>'); await api('POST', `/v1/tasks/${args[0]}/tags`, {tag_id:Number(args[1])}); console.log(`Tagged task ${args[0]} with tag ${args[1]}`); }
async function cmdUntagTask(args) { if (!args[0] || !args[1]) fail('Usage: taskitty untag-task <task_id> <tag_id>'); await api('DELETE', `/v1/tasks/${args[0]}/tags/${args[1]}`, {}); console.log(`Removed tag ${args[1]} from task ${args[0]}`); }
// --- Milestones ------------------------------------------------------------------
// Delivery milestones are workspace-wide. A milestone is done once every task linked
// to it is done (the API keeps that in step); milestone-done sets it by hand.
async function cmdMilestones() {
  const cats = await api('POST', '/v1/milestones', {});
  if (!cats.length) { console.log('No milestones yet: create-milestone-category "name", then create-milestone <category_id> "name"'); return; }
  for (const c of cats) {
    console.log(`Category: ${c.id}  ${c.name}`);
    for (const m of c.milestones || []) {
      const due = m.has_due_date && m.due_datetime ? `  due ${m.due_datetime.slice(0, 10)}` : '';
      console.log(`  ${m.id}  [${m.done ? 'x' : ' '}] ${m.name}  ${m.done_task_count || 0}/${m.task_count || 0} tasks done${due}`);
    }
  }
}
async function cmdCreateMilestoneCategory(args) { if (!args[0]) fail('Usage: taskitty create-milestone-category "name"'); const r = await api('POST', '/v1/milestone-categories', { name: payloadArg(args[0]) }); console.log(`Created milestone category id=${r.id}`); }
async function cmdCreateMilestone(args) {
  if (!args[0] || !args[1]) fail('Usage: taskitty create-milestone <category_id> "name" [--due <ISO date>] [--description "text"]');
  const r = await api('POST', '/v1/milestones/create', { category_id: Number(args[0]), name: payloadArg(args[1]) });
  const edit = {};
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--due' && args[i + 1] !== undefined) edit.due_datetime = args[++i];
    else if (args[i] === '--description' && args[i + 1] !== undefined) edit.description = payloadArg(args[++i]);
  }
  if (Object.keys(edit).length) await api('PATCH', `/v1/milestones/${r.id}`, edit);
  console.log(`Created milestone id=${r.id} in category ${args[0]}`);
}
async function cmdMilestoneDone(args) {
  if (!args[0]) fail('Usage: taskitty milestone-done <milestone_id> [true|false]');
  const done = args[1] === undefined ? true : !/^(false|0|no|off)$/i.test(args[1]);
  const r = await api('PATCH', `/v1/milestones/${args[0]}`, { done });
  console.log(`Milestone ${r.id} ${r.done ? 'done' : 'open'}`);
}
async function cmdMilestoneTask(args) { if (!args[0] || !args[1]) fail('Usage: taskitty milestone-task <task_id> <milestone_id>'); await api('POST', `/v1/tasks/${args[0]}/milestones`, { milestone_id: Number(args[1]) }); console.log(`Linked task ${args[0]} to milestone ${args[1]}`); }
async function cmdUnmilestoneTask(args) { if (!args[0] || !args[1]) fail('Usage: taskitty unmilestone-task <task_id> <milestone_id>'); await api('DELETE', `/v1/tasks/${args[0]}/milestones/${args[1]}`, {}); console.log(`Removed milestone ${args[1]} from task ${args[0]}`); }
async function cmdMembers() { for (const m of await api('POST', '/v1/members', {})) console.log(`${m.id}  ${m.name}${m.description ? ` - ${m.description}` : ''}`); }
async function cmdCreateMember(args) { const name = args[0]; if (!name) fail('Usage: taskitty create-member "name" [description]'); const r = await api('POST', '/v1/members/create', { name: payloadArg(name), description: args[1] ? payloadArg(args[1]) : undefined }); console.log(`Created member id=${r.id}`); }
async function cmdMemberTask(args) { if (!args[0] || !args[1]) fail('Usage: taskitty member-task <task_id> <member_id>'); await api('POST', `/v1/tasks/${args[0]}/members`, { member_id: Number(args[1]) }); console.log(`Assigned member ${args[1]} to task ${args[0]}`); }
async function cmdUnassignMember(args) { if (!args[0] || !args[1]) fail('Usage: taskitty unassign-member <task_id> <member_id>'); await api('DELETE', `/v1/tasks/${args[0]}/members/${args[1]}`, {}); console.log(`Unassigned member ${args[1]} from task ${args[0]}`); }
async function cmdBoardMember(args) { if (!args[0] || !args[1]) fail('Usage: taskitty board-member <board_id> <member_id>'); await api('POST', `/v1/boards/${args[0]}/members`, { member_id: Number(args[1]) }); console.log(`Assigned member ${args[1]} to board ${args[0]}`); }
async function cmdUnassignBoardMember(args) { if (!args[0] || !args[1]) fail('Usage: taskitty unassign-board-member <board_id> <member_id>'); await api('DELETE', `/v1/boards/${args[0]}/members/${args[1]}`, {}); console.log(`Unassigned member ${args[1]} from board ${args[0]}`); }

// --- Mind map and Flow chart ---------------------------------------------------
// The workspace's two free-form canvases (desktop Mind map and Flow chart views).
// Trees and documents travel as JSON files (--file), the same way agent-context-update
// does, so large payloads never hit the Windows command-line limit or shell quoting.
const MINDMAP_ADD_USAGE = 'Usage: taskitty mindmap-add (--file <json> | --title "text" [--body "notes"] [--x N --y N]) [--parent <thought_id>]\n' +
  '            --file holds {"thoughts":[{title, body?, x?, y?, children?:[...]}]}, an array of those, or one thought;\n' +
  '            thoughts without x/y get the tidy tree layout';
const MINDMAP_UPDATE_USAGE = 'Usage: taskitty mindmap-update <thought_id> [--title "text"] [--body "notes" | --clear-body] [--parent <id> | --topic] [--x N --y N]';
const FLOWCHART_SAVE_USAGE = 'Usage: taskitty flowchart-save --file <json>\n' +
  '            the file holds {"title":"...","nodes":[...],"edges":[...],"groups":[...]} (or {"title","document":{nodes,edges,groups}})';

function readJsonFile(file, usage) {
  if (!file) fail(usage);
  try { return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8')); } catch (e) { fail(`could not read JSON from ${file}: ${e.message}`); }
}

function numberFlag(value, flag) {
  const n = Number(value);
  if (value === undefined || !Number.isFinite(n)) fail(`${flag} needs a number`);
  return n;
}

function idFlag(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(`${flag} needs a positive whole number`);
  return n;
}

// Prints thoughts as an indented outline: "#id title (x, y)", notes on the lines below.
function printThoughtOutline(thoughts) {
  const ids = new Set(thoughts.map((t) => t.id));
  const kids = new Map();
  for (const t of thoughts) {
    const parent = t.parent_id != null && ids.has(t.parent_id) ? t.parent_id : null;
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(t);
  }
  const seen = new Set();
  const walk = (parent, depth) => {
    for (const t of (kids.get(parent) || []).sort((a, b) => a.y - b.y || a.id - b.id)) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const indent = '  '.repeat(depth);
      console.log(`${indent}- #${t.id} ${t.title || '(untitled)'} (${Math.round(t.x)}, ${Math.round(t.y)})`);
      if (t.body) for (const line of String(t.body).split(/\r?\n/)) console.log(`${indent}    > ${line}`);
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
}

async function cmdMindmap(args) {
  const thoughts = await api('POST', '/v1/mindmap', {});
  if (args.includes('--json')) { console.log(JSON.stringify(thoughts, null, 2)); return; }
  console.log(`Mind map: ${thoughts.length} thought(s). Lines read "#id title (x, y)"; x/y is the node's centre.`);
  printThoughtOutline(thoughts);
}

async function cmdMindmapAdd(args) {
  let file = null, title = null, body, x, y, parent;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--file') file = args[++i];
    else if (args[i] === '--title') title = args[++i];
    else if (args[i] === '--body') body = args[++i];
    else if (args[i] === '--x') x = numberFlag(args[++i], '--x');
    else if (args[i] === '--y') y = numberFlag(args[++i], '--y');
    else if (args[i] === '--parent') parent = idFlag(args[++i], '--parent');
    else fail(MINDMAP_ADD_USAGE);
  }
  if ((file === null) === (title === null)) fail(MINDMAP_ADD_USAGE);
  let thoughts;
  if (file !== null) {
    const doc = readJsonFile(file, MINDMAP_ADD_USAGE);
    thoughts = Array.isArray(doc) ? doc : Array.isArray(doc && doc.thoughts) ? doc.thoughts : [doc];
    const fileParent = doc && !Array.isArray(doc) ? (doc.parentId ?? doc.parent_id) : undefined;
    if (parent === undefined && Number.isInteger(fileParent)) parent = fileParent;
  } else {
    const one = { title: payloadArg(title) };
    if (body !== undefined) one.body = payloadArg(body);
    if (x !== undefined) one.x = x;
    if (y !== undefined) one.y = y;
    thoughts = [one];
  }
  const r = await api('POST', '/v1/mindmap/thoughts', parent === undefined ? { thoughts } : { thoughts, parent_id: parent });
  console.log(`Added ${r.count} thought(s)${parent === undefined ? '' : ` under #${parent}`}:`);
  const byId = new Map((r.thoughts || []).map((t) => [t.id, t]));
  const walk = (nodes, depth) => nodes.forEach((n) => {
    const t = byId.get(n.id) || {};
    console.log(`${'  '.repeat(depth)}- #${n.id} ${n.title} (${Math.round(t.x ?? 0)}, ${Math.round(t.y ?? 0)})`);
    walk(n.children || [], depth + 1);
  });
  walk(r.tree || [], 0);
}

async function cmdMindmapUpdate(args) {
  const id = idFlag(args[0], '<thought_id>');
  const body = {};
  const next = (i) => { if (args[i] === undefined) fail(MINDMAP_UPDATE_USAGE); return args[i]; };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--title') body.title = payloadArg(next(++i));
    else if (args[i] === '--body') body.body = payloadArg(next(++i));
    else if (args[i] === '--clear-body') body.body = null;
    else if (args[i] === '--parent') body.parent_id = idFlag(args[++i], '--parent');
    else if (args[i] === '--topic') body.parent_id = null;
    else if (args[i] === '--x') body.x = numberFlag(args[++i], '--x');
    else if (args[i] === '--y') body.y = numberFlag(args[++i], '--y');
    else fail(MINDMAP_UPDATE_USAGE);
  }
  if (!Object.keys(body).length) fail(MINDMAP_UPDATE_USAGE);
  const t = await api('PATCH', `/v1/mindmap/thoughts/${id}`, body);
  console.log(`Updated thought #${t.id} ${t.title} parent=${t.parent_id ?? 'none (topic)'} (${Math.round(t.x)}, ${Math.round(t.y)})`);
}

async function cmdMindmapRemove(args) {
  const id = idFlag(args[0], '<thought_id>');
  const extra = args.slice(1);
  if (extra.some((a) => a !== '--recursive')) fail('Usage: taskitty mindmap-remove <thought_id> [--recursive]');
  const r = await api('DELETE', `/v1/mindmap/thoughts/${id}`, { recursive: extra.includes('--recursive') });
  const moved = r.movedUp.length ? `; moved up a level: ${r.movedUp.map((n) => `#${n}`).join(', ')}` : '';
  console.log(`Removed thought(s) ${r.removed.map((n) => `#${n}`).join(', ')}${moved}`);
}

async function cmdMindmapTidy(args) {
  let root;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root') root = idFlag(args[++i], '--root');
    else fail('Usage: taskitty mindmap-tidy [--root <thought_id>]');
  }
  const r = await api('POST', '/v1/mindmap/tidy', root === undefined ? {} : { root_id: root });
  console.log(`Tidied the mind map${root === undefined ? '' : ` tree of #${root}`}: ${r.moved} thought(s) moved.`);
}

async function cmdFlowchart(args) {
  const r = await api('POST', '/v1/flowchart', {});
  const doc = r.document || {};
  if (args.includes('--json')) { console.log(JSON.stringify(typeof doc === 'string' ? { title: r.title, raw: doc } : { title: r.title, ...doc }, null, 2)); return; }
  if (!r.exists) { console.log('Flow chart: none saved yet (the view shows its demo document until one is saved).'); return; }
  if (typeof doc === 'string') { console.log(`Flow chart "${r.title}": the stored document is not valid JSON:\n${doc}`); return; }
  console.log(`Flow chart "${r.title}": ${(doc.nodes || []).length} node(s), ${(doc.edges || []).length} edge(s), ${(doc.groups || []).length} group(s).`);
  console.log(JSON.stringify({ title: r.title, ...doc }, null, 2));
}

async function cmdFlowchartSave(args) {
  let file = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--file') file = args[++i];
    else fail(FLOWCHART_SAVE_USAGE);
  }
  const doc = readJsonFile(file, FLOWCHART_SAVE_USAGE);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(FLOWCHART_SAVE_USAGE);
  const { title, document, ...parts } = doc;
  const r = await api('POST', '/v1/flowchart/save', { title, document: document ?? parts });
  console.log(`Saved flow chart "${r.title}": ${r.nodes} node(s), ${r.edges} edge(s), ${r.groups} group(s); ${r.autoPlaced} node(s) auto-placed.`);
}

const action = process.argv[2] || 'status';
const { args: rest, workspace, targetWorkspace } = extractWorkspaceFlag(process.argv.slice(3));
cliWorkspace = workspace;
cliTargetWorkspace = targetWorkspace;
const run = (fn) => fn().catch((e) => fail(e.message));

switch (action) {
  case 'configure': cmdConfigure(rest); break;
  case 'configure-url': cmdConfigureUrl(rest); break;
  case 'which': cmdWhich(); break;
  case 'start': run(cmdStart); break;
  case 'stop': run(cmdStop); break;
  case 'status': run(cmdStatus); break;
  case 'health': run(cmdHealth); break;
  case 'token': cmdToken(); break;
  case 'boards': run(cmdBoards); break;
  case 'create-board': run(() => cmdCreateBoard(rest)); break;
  case 'create-list': run(() => cmdCreateList(rest)); break;
  case 'delete-list': run(() => cmdDeleteList(rest)); break;
  case 'workspace-groups': run(cmdWorkspaceGroups); break;
  case 'create-workspace': run(() => cmdCreateWorkspace(rest)); break;
  case 'create-group': run(() => cmdCreateGroup(rest)); break;
  case 'assign-group': run(() => cmdAssignGroup(rest)); break;
  case 'project-config': run(() => cmdProjectConfig(rest)); break;
  case 'delete-board': run(() => cmdDeleteBoard(rest)); break;
  case 'board': run(() => cmdBoard(rest)); break;
  case 'add': run(() => cmdAdd(rest)); break;
  case 'move': run(() => cmdMove(rest)); break;
  case 'move-list': run(() => cmdMoveList(rest)); break;
  case 'move-board': run(() => cmdMoveBoard(rest)); break;
  case 'done': case 'undone': case 'doing': case 'off_doing': case 'on_hold': case 'off_on_hold':
    run(() => cmdFlag(action, rest)); break;
  case 'rename': run(() => cmdRename(rest)); break;
  case 'description': run(() => cmdDescription(rest)); break;
  case 'start-date': run(() => cmdStartDate(rest)); break;
  case 'due-date': run(() => cmdDueDate(rest)); break;
  case 'list-tasks': run(() => cmdListTasks(rest)); break;
  case 'task': run(() => cmdTask(rest)); break;
  case 'comment': run(() => cmdComment(rest)); break;
  case 'reflections': run(() => cmdReflections(rest)); break;
  case 'edit_comment': run(() => cmdEditComment(rest)); break;
  case 'delete_comment': run(() => cmdDeleteComment(rest)); break;
  case 'attach': run(() => cmdAttach(rest)); break;
  case 'comment-attach': run(() => cmdCommentAttach(rest)); break;
  case 'tags': run(() => cmdTags(rest)); break;
  case 'create-tag': run(() => cmdCreateTag(rest)); break;
  case 'tag-task': run(() => cmdTagTask(rest)); break;
  case 'untag-task': run(() => cmdUntagTask(rest)); break;
  case 'members': run(cmdMembers); break;
  case 'milestones': run(cmdMilestones); break;
  case 'create-milestone-category': run(() => cmdCreateMilestoneCategory(rest)); break;
  case 'create-milestone': run(() => cmdCreateMilestone(rest)); break;
  case 'milestone-done': run(() => cmdMilestoneDone(rest)); break;
  case 'milestone-task': run(() => cmdMilestoneTask(rest)); break;
  case 'unmilestone-task': run(() => cmdUnmilestoneTask(rest)); break;
  case 'create-member': run(() => cmdCreateMember(rest)); break;
  case 'member-task': run(() => cmdMemberTask(rest)); break;
  case 'unassign-member': run(() => cmdUnassignMember(rest)); break;
  case 'board-member': run(() => cmdBoardMember(rest)); break;
  case 'unassign-board-member': run(() => cmdUnassignBoardMember(rest)); break;
  case 'delete': run(() => cmdDelete(rest)); break;
  case 'export-markdown': run(() => cmdExportMarkdown(rest)); break;
  case 'report-text': run(() => cmdReportText(rest)); break;
  case 'graph-export': run(() => cmdGraphExport(rest)); break;
  case 'links': run(() => cmdLinks(rest)); break;
  case 'link': run(() => cmdLink(rest)); break;
  case 'unlink': run(() => cmdUnlink(rest)); break;
  case 'release': run(() => cmdRelease(rest)); break;
  case 'version': run(() => cmdVersion(rest)); break;
  case 'agent-context': run(cmdAgentContext); break;
  case 'agent-context-update': run(() => cmdAgentContextUpdate(rest)); break;
  case 'activity': run(() => cmdActivity(rest)); break;
  case 'delete-markdown': run(() => cmdDeleteMarkdown(rest)); break;
  case 'mindmap': run(() => cmdMindmap(rest)); break;
  case 'mindmap-add': run(() => cmdMindmapAdd(rest)); break;
  case 'mindmap-update': run(() => cmdMindmapUpdate(rest)); break;
  case 'mindmap-remove': run(() => cmdMindmapRemove(rest)); break;
  case 'mindmap-tidy': run(() => cmdMindmapTidy(rest)); break;
  case 'flowchart': run(() => cmdFlowchart(rest)); break;
  case 'flowchart-save': run(() => cmdFlowchartSave(rest)); break;
  default:
    console.log(`Taskitty API CLI - endpoint ${API_URL} (override with TASKITTY_API_URL)`);
    console.log('Lifecycle : configure <taskitty-api path> | configure-url <http://host:port> | which | start | stop | status | health | token');
    console.log('Tasks     : boards | create-board "name" [description] [--template default] | create-list <board_id> "name" | delete-list <list_id> | delete-board <board_id>');
    console.log('Project   : project-config [directory] [--replace] [--author-id N --author-name "name"] writes taskitty.json via the API');
    console.log('            board <board_id> | tags <board_id> | create-tag "<board_id>" "name" [color]');
    console.log('            tag-task <task_id> <tag_id> | untag-task <task_id> <tag_id>');
    console.log('Milestones: milestones | create-milestone-category "name" | create-milestone <category_id> "name" [--due <ISO>] [--description "text"]');
    console.log('            milestone-task <task_id> <milestone_id> | unmilestone-task <task_id> <milestone_id> | milestone-done <milestone_id> [true|false]');
    console.log('            (a milestone is marked done automatically once every linked task is done)');
    console.log('Members   : members | create-member "name" [description] | member-task <task_id> <member_id>');
    console.log('            unassign-member <task_id> <member_id>');
    console.log('Board mem : board-member <board_id> <member_id> | unassign-board-member <board_id> <member_id>');
    console.log('Cards     : add <list_id> "name" | move <task_id> <list_id> [--target-workspace <path>] (across boards, or across workspaces with the flag) | task <task_id> | list-tasks <list_id>');
    console.log('Moves     : move-list <list_id> <board_id> [--target-workspace <path>] | move-board <board_id> --target-workspace <path>');
    console.log('            done|undone|doing|off_doing|on_hold|off_on_hold <task_id>');
    console.log('            rename|description accept inline text or @file for quotes/newlines | delete <task_id>');
    console.log('Dates     : start-date|due-date <task_id> "<ISO-8601 datetime>" | clear  (e.g. "2026-09-07T00:00:00.000Z")');
    console.log('Comments  : comment <task_id> "text" | edit_comment <comment_id> "new text" (both accept @file)');
    console.log('            delete_comment <comment_id> - ids come from `task` or the board graph');
    console.log('Finishing : reflections <task_id> [--cause|--solution|--troubles|--findings|--todos|--other "text"|@file] [--blog] [--follow-up]');
    console.log('            structured finishing comment (Reflections sections); --blog saves a draft note, --follow-up creates the follow-up card');
    console.log('Files     : attach <task_id> <file> sets the card cover | comment-attach <comment_id> <file>');
    console.log('Export    : export-markdown <board_id> [--scope board|list|task] [--format lists|single] [--list-id N|--task-id N] [--max-age-days N|--limit N|--clean] [--out file.md|dir/]');
    console.log('            filters like the GUI: --tags id,id --members id,id --milestones id,id --versions v1,v2 --due any|overdue|today --hide-hidden');
    console.log('Reports   : report-text <progress|changelog|roadmap> [--boards id,id] [--tags name,name] [--versions v1,v2] [--from-date YYYY-MM-DD] [--to-date YYYY-MM-DD]');
    console.log('Links     : links <task_id> | link <from_id> <to_id> <blocks|related|parent|follow_up> | unlink <link_id>');
    console.log('Graph     : graph-export [--boards id,id] [--tags id,id] [--from D] [--to D] [--include-done] [--linked-only] [--format graphify|taskitty] [--out graphify-out/graph.json]');
    console.log('Activity  : activity [--days N | --from YYYY-MM-DD [--to YYYY-MM-DD]] [--boards id,id] [--upcoming-days N]');
    console.log('            calendar view by local day: done, worked on, added, starts/due, then upcoming and overdue');
    console.log('Mind map  : mindmap [--json] | mindmap-add (--file tree.json | --title "t" [--body "n"] [--x N --y N]) [--parent <id>]');
    console.log('            mindmap-update <id> [--title] [--body|--clear-body] [--parent <id>|--topic] [--x N --y N] | mindmap-remove <id> [--recursive] | mindmap-tidy [--root <id>]');
    console.log('Flow chart: flowchart [--json] | flowchart-save --file doc.json  ({title, nodes, edges, groups}; validated, defaults filled, unplaced nodes laid out)');
    console.log('Context   : agent-context prints SOUL.md, USER.md and the workspace project prompt (read it first)');
    console.log('            agent-context-update <user|soul|project> (--file <path> | --text <text>) [--append] rewrites one, or adds a note');
    console.log('Releases  : version [X.Y.Z[.yyyymmddHHMMss]] shows or sets the workspace version | release [--version X.Y.Z[.stamp]] [--board id] [--tasks id,id] [--date ISO] [--dry-run]');
    console.log('            release stamps every done, unreleased task with a released date and the version it shipped in');
    console.log('Workspaces: workspace-groups | create-workspace "name" [--group-id N | --group-alias X]');
    console.log('            create-group "name" [--parent-id N | --parent-alias X]  (registry-level; no --workspace)');
    console.log('            assign-group <path-or-alias> [--group-id N | --group-alias X] | --ungroup  (move a workspace into/out of a folder)');
    console.log('Workspace : --workspace <path> on any task action; otherwise ./taskitty.json "databasePath" (cwd); else the API active workspace');
    console.log('            move/move-list/move-board also accept --target-workspace <path>: source = --workspace/config, target = the flag');
    console.log('Board ids : board/tags/create-tag/export-markdown require an explicit <board_id>; list them with `boards` and pick the one that documents this project');
    console.log('Author    : add/comment attribute tasks/comments to ./taskitty.json "authorId" when that config selected the workspace (per-workspace member id)');
    process.exit(action === 'help' || action === '--help' ? 0 : 1);
}
