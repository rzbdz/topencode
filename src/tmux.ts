import { basename, dirname, join } from "node:path";
import type { LiveTab, AttachContext } from "./types.ts";
import { dashboardCommand, MARKER_VALUE, quoteArg, shellLaunch } from "./config.ts";
import { P } from "./profile.ts";
import { withLock } from "./lock.ts";
import { stateDir } from "./mask.ts";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";

/**
 * Product constants, resolved lazily.
 *
 * The entry point selects a profile before any engine code runs, but a
 * module-level `const` would be evaluated at import time — i.e. before that
 * selection — so these are getters rather than values.
 */
const cfg = {
  get session() {
    return P().tmuxSession;
  },
  get opt() {
    return P().opt;
  },
  get roles() {
    return P().roles;
  },
  get shell() {
    return P().shellBin;
  },
  get shellPercent() {
    return P().shellPanePercent;
  },
  get historyLimit() {
    return P().historyLimit;
  },
  get agentName() {
    return P().agentName;
  },
};

/**
 * Where this tool keeps its tmux socket.
 *
 * Left alone, tmux puts it in `$TMUX_TMPDIR` (or `/tmp`) as
 * `<dir>/tmux-<uid>/default`. On WSL that default is a trap: every temp-dir
 * sweeper on the box — `systemd-tmpfiles` (its `/tmp` entry is type `D`, which
 * deletes old entries), `tmpreaper`, and the space-guard/space-used cleaners
 * that this machine runs every few minutes — deletes entries under `/tmp` by
 * age. A tmux socket is a Unix socket *file*, so once its parent directory is
 * old enough the sweeper does `rm -rf` on it; the server keeps running (a
 * deleted socket still has its inode open) but the path is gone, and every new
 * `tmux` invocation fails with "No such file or directory". That is exactly the
 * "tmux server … is gone" state the dashboard then reports, and
 * `tmux kill-server` cannot help because it cannot reach the server either.
 *
 * So the socket lives in our own state directory, which no sweeper touches.
 * An explicit `TMUX_TMPDIR` still wins: a deliberate choice should not be
 * overridden.
 *
 * Two socket paths can therefore be live during the upgrade: the legacy one
 * (`/tmp` or whatever the environment used before this build) and ours. The
 * server this process was started *by* is always the one to keep using — its
 * `$TMUX` names the path — so a session started under the old build stays
 * reachable until it is restarted, and only then does the new path take over.
 */
function stateSocketDir(): string {
  return stateDir();
}

/** The pre-upgrade location: whatever `TMUX_TMPDIR` said, else tmux's `/tmp`. */
function legacySocketDir(): string {
  const env = process.env.TMUX_TMPDIR;
  return env && env.length > 0 ? env : "/tmp";
}

/**
 * Does a tmux server answer on this socket path right now?
 *
 * Cheaper and more honest than trusting the path's existence: a sweep can
 * leave a zero-byte file behind (or tmux itself can re-create an empty one),
 * so the only proof of life is the server answering.
 */
function serverAnswersOn(socket: string): boolean {
  if (!existsSync(socket)) return false;
  const r = Bun.spawnSync(["tmux", "-S", socket, "list-sessions"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return r.exitCode === 0;
}

/**
 * `$TMUX` is `<socket-path>,<pid>,<session-id>`. The path is what the server
 * that started this process listens on — legacy `/tmp` path or ours, it does
 * not matter: it is by definition the right one to keep using.
 */
function socketPathFromEnv(): string | null {
  const tmuxEnv = process.env.TMUX;
  if (!tmuxEnv) return null;
  const path = tmuxEnv.split(",")[0];
  return path && path.startsWith("/") ? path : null;
}

function dirOf(tmuxTmpDir: string): string {
  return join(tmuxTmpDir, `tmux-${uid()}`);
}

function hasSessionIn(dir: string): boolean {
  const socket = join(dir, "default");
  // No path, or a zero-byte path: a sweeper unlinked the socket and something
  // re-created an empty file. Either way there is no server to reach.
  if (!existsSync(socket) || isEmptySocket(socket)) return false;
  const r = Bun.spawnSync(["tmux", "-S", socket, "has-session", "-t", cfg.session], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return r.exitCode === 0;
}

/** The socket directory this process should talk to. */
function socketDir(): string {
  // An explicit TMUX_TMPDIR is a user decision; tmux's own naming applies.
  const explicit = process.env.TMUX_TMPDIR;
  if (explicit && explicit.length > 0) return dirOf(explicit);
  // Started by a server (the dashboard, or any child): keep that server's
  // directory, which may be the legacy one if this session predates the move.
  const fromEnv = socketPathFromEnv();
  if (fromEnv) return dirname(fromEnv);
  // A fresh CLI invocation: adopt a session still held by a legacy server so
  // installing over a running session does not orphan it, and fall back to our
  // own directory only when there is nothing to adopt.
  const legacy = dirOf(legacySocketDir());
  const own = dirOf(stateSocketDir());
  if (legacy !== own && hasSessionIn(legacy)) return legacy;
  return own;
}

/** A socket path that exists but has no listener: size 0, unlike a live socket. */
function isEmptySocket(path: string): boolean {
  try {
    return statSync(path).size === 0;
  } catch {
    return false;
  }
}

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/**
 * The socket directory, resolved once per process, on first use rather than at
 * import time.
 *
 * `stateSocketDir()` reads the active profile, and the entry points select one
 * only after this module has been imported — a module-level call would throw
 * "no profile selected" before `main()` ever runs.
 *
 * A process started *outside* a server may later have to recover from a swept
 * socket. tmux resolves its socket as `$TMUX` first, so the only way to pin a
 * specific path is a socket path we know: `-S`. Everything goes through
 * `spawnTmux`, which passes it.
 */
let resolvedSocketDir: string | null = null;
function socketDirCached(): string {
  if (resolvedSocketDir === null) {
    resolvedSocketDir = socketDir();
  }
  return resolvedSocketDir;
}

/** The `tmux-<uid>` directory for the socket chosen above. */
function tmuxSocketDir(): string {
  return socketDirCached();
}

function tmuxSocketPath(): string {
  return join(tmuxSocketDir(), "default");
}

/**
 * Make sure the socket's parent directory exists before tmux is called.
 *
 * tmux creates it itself, but only for a *new* server; the health check below
 * also wants it to exist so it can tell "the socket was deleted" apart from
 * "no server was ever started here".
 */
function ensureSocketDir(): void {
  try {
    mkdirSync(tmuxSocketDir(), { recursive: true, mode: 0o700 });
  } catch {}
}

/** Does the socket *file* exist at the path tmux would use? */
export function socketPresent(): boolean {
  return existsSync(tmuxSocketPath());
}

/** Spawn tmux pinned to the socket this process decided on. */
function spawnTmux(args: string[], stdio: "pipe" | "inherit" = "pipe") {
  const socket = tmuxSocketPath();
  if (stdio === "inherit") {
    return Bun.spawn(["tmux", "-S", socket, ...args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
  }
  return Bun.spawn(["tmux", "-S", socket, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "inherit",
  });
}

async function tmux(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  ensureSocketDir();
  const proc = spawnTmux(args);

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

/** Set TOPENCODE_DEBUG=1 (or TCLAUDE_DEBUG=1) to trace tmux calls on stderr. */
function debugLog(label: string, r: { code: number; stdout: string; stderr: string }, value?: unknown) {
  if (!process.env.TOPENCODE_DEBUG && !process.env.TCLAUDE_DEBUG) return;
  process.stderr.write(
    `debug ${label}: rc=${r.code} out=${JSON.stringify(r.stdout.trim())} err=${JSON.stringify(r.stderr.trim())}` +
      (value === undefined ? "" : ` => ${JSON.stringify(value)}`) +
      "\n",
  );
}

async function tmuxOk(args: string[]): Promise<boolean> {
  return (await tmux(args)).code === 0;
}

/**
 * The dashboard drives tmux with plain `tmux` commands, which resolve the
 * server through `$TMUX` and fall back to the default socket path. If a second
 * server ever binds that path while the dashboard's own server still holds the
 * panes, every click lands in the *other* server: the screen never changes and
 * nothing reports why. (That is not hypothetical — it is what made `home`
 * appear unresponsive on WSL, where tmux happily lets a newcomer unlink and
 * re-bind an existing socket path.)
 *
 * A dashboard is always started *by* the server as a pane process, so `$TMUX`
 * names the server that owns it. Recording the pid there and comparing it with
 * whatever `tmux` reaches now is enough to name the problem out loud.
 */
let ownServerPid: number | null = null;

function rememberOwnServer(): void {
  const tmuxEnv = process.env.TMUX;
  if (!tmuxEnv) return;
  const pid = Number(tmuxEnv.split(",")[1]);
  if (Number.isFinite(pid) && pid > 0) ownServerPid = pid;
}

export async function sessionExists(): Promise<boolean> {
  return tmuxOk(["has-session", "-t", cfg.session]);
}

/**
 * Fail loudly when the tmux this process would talk to is not the one that
 * started it. Returns a message worth showing the user, or null when fine.
 */
export async function describeServerSplit(): Promise<string | null> {
  if (ownServerPid === null) return null;
  const r = await tmux(["display-message", "-p", "#{pid}"]);
  if (r.code !== 0) {
    // The server that started this dashboard is its parent, so check the pid
    // before blaming it: if it is alive with an unlinked socket, the WSL
    // temp-sweeper took the path (see `socketDir`), and no `kill-server` can
    // reach it — the fix is to signal the pid. Anything else is tmux's own
    // error, reported verbatim.
    if (pidAlive(ownServerPid) && orphanedServerPid() !== null) {
      return (
        `tmux server ${ownServerPid} is still running but its socket was swept away — ` +
        `kill ${ownServerPid}, then run \`${P().name}\` again`
      );
    }
    return `tmux server ${ownServerPid} is gone (${r.stderr.trim() || "no server"}); run \`${P().name} kill\` and start again`;
  }
  const reached = Number(r.stdout.trim());
  if (!Number.isFinite(reached) || reached === ownServerPid) return null;
  return `this dashboard belongs to tmux server ${ownServerPid}, but \`tmux\` now reaches server ${reached}; ` +
    `another server took over the socket. Run \`tmux kill-server\`, then \`${P().name}\` again`;
}

/** Is `pid` a live process? `EPERM` still means alive. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The state the dashboard needs to explain: its server is alive but no tmux
 * client can reach it because the socket path was swept away. Returns the
 * server pid in that case, null otherwise (including when the server is
 * simply gone).
 */
export function orphanedServerPid(): number | null {
  if (ownServerPid === null) return null;
  if (!pidAlive(ownServerPid)) return null;
  const fromEnv = socketPathFromEnv();
  if (fromEnv === null) return null;
  // The server answering on its own recorded path is the normal case.
  if (serverAnswersOn(fromEnv)) return null;
  return ownServerPid;
}

rememberOwnServer();

export function resolveAttachContext(): AttachContext {
  const tmuxEnv = process.env.TMUX;
  if (!tmuxEnv) return { kind: "outside" };
  const current = process.env[P().currentSessionEnv];
  if (current === cfg.session) return { kind: "inside-own" };
  return { kind: "inside-other", sessionName: current ?? "" };
}

async function currentClientSession(): Promise<string | null> {
  if (!process.env.TMUX) return null;
  const r = await tmux(["display-message", "-p", "#{session_name}"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function applySessionOptions(): Promise<void> {
  const set = (args: string[]) =>
    tmux(["set-option", "-t", cfg.session, ...args]);
  await set([cfg.opt.marker, MARKER_VALUE]);
  await set(["mouse", "on"]);
  await set(["history-limit", String(cfg.historyLimit)]);
  if (atLeast(3, 3)) {
    await set([
      "remain-on-exit-format",
      "#[fg=colour203,bold] ✗ exited #{pane_dead_status} #[default]#[fg=colour245] scroll up for the error · Ctrl-b & to close this tab#[default]",
    ]);
  }
  await set(["base-index", "0"]);
  await set(["pane-base-index", "0"]);
  await set(["renumber-windows", "on"]);
  await set(["status", "on"]);
  await set(["status-interval", "5"]);
  await set(["status-position", "bottom"]);
  await set(["status-justify", "left"]);
  await set(["status-left-length", "40"]);
  await set(["status-right-length", "60"]);
  await set(["status-style", "bg=colour236,fg=colour248"]);
  await set(["message-style", "bg=colour39,fg=colour232,bold"]);
  await set(["pane-border-style", "fg=colour238"]);
  await set(["pane-active-border-style", "fg=colour39"]);
  await set([
    "status-left",
    `#[bg=colour39,fg=colour232,bold] ⌂ ${P().name} #[bg=colour236,fg=colour39]#[default] `,
  ]);
  await set([
    "status-right",
    "#[fg=colour240]M2-click tab ▸ close #[fg=colour232,bg=colour244,bold] %H:%M #[default]",
  ]);
  await applyWindowFormats();

  await applyPaneHooks();

  await tmux([
    "bind-key",
    "-n",
    "MouseDown2Status",
    "if",
    "-F",
    `#{!=:#{${cfg.opt.session}},}`,
    "kill-window -t=",
  ]);
}

/** Computed per call: `cfg` reads the profile, which is selected at entry. */
function guard(): string {
  return `#{==:#{${cfg.opt.marker}},${MARKER_VALUE}}`;
}

function and(a: string, b: string): string {
  return `#{&&:${a},${b}}`;
}

/**
 * Hooks that must fire for panes this session owns.
 *
 * tmux 3.2a accepts `set-hook -t <session>` and stores it, but never fires it;
 * only the global (`-g`) table actually runs. Every hook is therefore global
 * and guarded by the session marker, so it cannot touch the user's other tmux
 * sessions.
 *
 * `pane-exited` only exists from tmux 3.5, and 3.2a/b at most *stores* an
 * unknown hook name without ever firing it, so the version is checked rather
 * than assumed. On older servers the `pane-died` rule below is the whole
 * mechanism; it fires when a pane's process exits on its own, which is the case
 * that used to strand a dead pane.
 */
async function applyPaneHooks(): Promise<void> {
  const g = guard();
  const inTab = and(g, "#{!=:#{window_index},0}");

  // Close a tab when its last pane goes away. From 3.5 `pane-exited` covers
  // clean exits too; older servers only have the pane-died path below.
  if (atLeast(3, 5)) {
    await tmux([
      "set-hook",
      "-g",
      "pane-exited",
      `if -F "${inTab}" kill-window`,
    ]);
  }

  // tmux 3.0a lists every hook name in its table whether or not a command is
  // attached, and `set-hook -gu` cannot remove that, so an unused pane-exited
  // entry there is a listing artefact, not a stray rule.

  // Dashboard pane: respawn it, so a dashboard crash cannot kill the session.
  const dashboard = and(
    g,
    `#{==:#{${cfg.opt.role}},${cfg.roles.dashboard}}`,
  );
  await tmux([
    "set-hook",
    "-g",
    "pane-died",
    `if -F "${dashboard}" "respawn-pane -k ${dashboardCommand()}"`,
  ]);
  // A tab's last pane exiting (agent quit, `exit` in the shell) leaves a dead
  // pane behind; close the tab. Appended, so the dashboard rule above runs first.
  await tmux(["set-hook", "-ga", "pane-died", `if -F "${inTab}" kill-window`]);
}

/**
 * Bring a session started by an older build up to date without restarting it:
 * reapply options and hooks, reset per-window `remain-on-exit`, and stop the
 * shell panes from echoing OSC colour replies as `rgb:...` garbage.
 */
export async function healSession(): Promise<void> {
  if (!(await sessionExists())) return;
  await loadVersion();
  debugLog("heal", { code: 0, stdout: "", stderr: "" }, { version: tmuxVersion });
  await applySessionOptions();
  for (const tab of await listTabs()) {
    if (tab.windowIndex === 0) continue;
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(tab.windowId),
      "remain-on-exit",
      holdValue(),
    ]);
  }
  const panes = await tmux([
    "list-panes",
    "-s",
    "-t",
    cfg.session,
    "-F",
    `#{pane_id}\t#{${cfg.opt.role}}`,
  ]);
  for (const line of panes.stdout.split("\n").filter((l) => l.length > 0)) {
    const [paneId, role] = line.split("\t");
    if (paneId && role === cfg.roles.shell) await denyPassthrough(paneId);
  }
}

export async function ensureSession(): Promise<void> {
  // The lock is a lockfile rather than `tmux wait-for`: see src/lock.ts for why
  // (a killed process used to leave the boot lock held in the server for ever,
  // which made every subsequent click in the dashboard do nothing).
  await withLock(`${P().name}-boot`, async () => {
    if (await sessionExists()) {
      await healSession();
      return;
    }
    await loadVersion();
    const dashCmd = dashboardCommand();
    await tmux([
      "new-session",
      "-d",
      "-s",
      cfg.session,
      "-n",
      "home",
      dashCmd,
    ]);
    await applySessionOptions();
    await tmux([
      "set-option",
      "-pq",
      "-t",
      `${cfg.session}:0.0`,
      cfg.opt.role,
      cfg.roles.dashboard,
    ]);
    await tmux(["set-option", "-w", "-t", `${cfg.session}:0`, "remain-on-exit", "on"]);
    await tmux([
      "set-option",
      "-pq",
      "-t",
      `${cfg.session}:0.0`,
      "remain-on-exit",
      "on",
    ]);
  });
}

function windowTarget(windowId: string): string {
  return windowId;
}

export async function listTabs(): Promise<LiveTab[]> {
  if (!(await sessionExists())) return [];
  const fmt = [
    "#{window_index}",
    "#{window_id}",
    `#{${cfg.opt.session}}`,
    `#{${cfg.opt.dir}}`,
    "#{window_active}",
  ].join("\t");
  const r = await tmux(["list-windows", "-t", cfg.session, "-F", fmt]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => {
      const [idx, wid, ses, dir, active] = line.split("\t");
      return {
        windowIndex: Number(idx),
        windowId: wid ?? "",
        sessionId: ses && ses.length > 0 ? ses : undefined,
        directory: dir && dir.length > 0 ? dir : undefined,
        active: active === "1",
      } satisfies LiveTab;
    });
}

async function findWindowBySession(sessionId: string): Promise<LiveTab | null> {
  const tabs = await listTabs();
  return tabs.find((t) => t.sessionId === sessionId) ?? null;
}

async function selectWindow(windowId: string): Promise<void> {
  await tmux(["select-window", "-t", windowTarget(windowId)]);
}

async function createTabWindow(
  directory: string,
  launchCmd: string,
): Promise<string> {
  const r = await tmux([
    "new-window",
    "-t",
    cfg.session,
    "-c",
    directory,
    "-P",
    "-F",
    "#{window_id}",
    launchCmd,
  ]);
  if (r.code !== 0) {
    throw new Error(`new-window failed: ${r.stderr.trim()}`);
  }
  const windowId = r.stdout.trim();
  await applyWindowFormats();
  return windowId;
}

async function splitShell(windowId: string, directory: string): Promise<void> {
  await tmux([
    "split-window",
    "-h",
    "-p",
    String(cfg.shellPercent),
    "-t",
    windowTarget(windowId),
    "-c",
    directory,
    cfg.shell,
  ]);
}

async function tagWindow(
  windowId: string,
  sessionId: string,
  directory: string,
): Promise<void> {
  await tmux([
    "set-option",
    "-wq",
    "-t",
    windowTarget(windowId),
    cfg.opt.session,
    sessionId,
  ]);
  await tmux([
    "set-option",
    "-wq",
    "-t",
    windowTarget(windowId),
    cfg.opt.dir,
    directory,
  ]);
  await tmux([
    "set-option",
    "-wq",
    "-t",
    windowTarget(windowId),
    "remain-on-exit",
    holdValue(),
  ]);
}

function truncTitle(s: string, max: number): string {
  let w = 0;
  let out = "";
  for (const ch of s) {
    const cw = (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
    if (w + cw > max) return out + "…";
    out += ch;
    w += cw;
  }
  return out;
}

async function setWindowTitle(windowId: string, title: string): Promise<void> {
  const short = truncTitle(title, 16);
  await tmux([
    "set-option",
    "-wq",
    "-t",
    windowTarget(windowId),
    cfg.opt.title,
    short,
  ]);
  await tmux([
    "set-option",
    "-wq",
    "-t",
    windowTarget(windowId),
    "automatic-rename",
    "off",
  ]);
  await tmux(["rename-window", "-t", windowTarget(windowId), short]);
}

async function tagPaneRoles(windowId: string): Promise<void> {
  const r = await tmux([
    "list-panes",
    "-t",
    windowTarget(windowId),
    "-F",
    "#{pane_id}\t#{pane_index}",
  ]);
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  for (const line of lines) {
    const [paneId, idx] = line.split("\t");
    if (!paneId) continue;
    const role = idx === "0" ? cfg.roles.agent : cfg.roles.shell;
    await tmux(["set-option", "-pq", "-t", paneId, cfg.opt.role, role]);
    if (role === cfg.roles.shell) await denyPassthrough(paneId);
  }
}

/**
 * The agent asks the terminal for its colours with OSC 10/11, and the reply is
 * delivered to whichever pane holds focus. Clicking the status bar can route it
 * to the shell pane, which echoes `rgb:...` at the prompt. Pane-scoped, so the
 * user's global allow-passthrough is left alone.
 */
async function denyPassthrough(paneId: string): Promise<void> {
  if (!atLeast(3, 3)) return; // allow-passthrough is 3.3+
  await tmux(["set-option", "-pq", "-t", paneId, "allow-passthrough", "off"]);
}

/**
 * The tmux version this process talks to, cached after the first probe.
 *
 * Capability differences here are per-version, not per-option: `failed` as a
 * `remain-on-exit` value and the `pane-exited` hook both arrived in later tmux
 * releases, and an older server either rejects the value or silently stores a
 * hook for an event it never emits. Asking the version once is the only check
 * that actually distinguishes them.
 */
let tmuxVersion: number[] | null = null;
async function loadVersion(): Promise<void> {
  const r = await tmux(["display-message", "-p", "#{version}"]);
  const m = r.stdout.match(/(\d+)\.(\d+)/);
  tmuxVersion = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  debugLog(`tmux version probe`, r, tmuxVersion);
}
function atLeast(major: number, minor: number): boolean {
  if (!tmuxVersion) return true; // unknown: assume modern, callers still guard
  const [a, b] = tmuxVersion;
  return a > major || (a === major && b >= minor);
}

/**
 * Value for `remain-on-exit` on a tab window. `failed` (keep only non-zero
 * exits) needs tmux 3.4+; older servers reject it and silently keep the default,
 * which is the dead-pane behaviour we are avoiding. `on` plus the pane-died
 * hook closes the tab on a clean exit either way.
 */
function holdValue(): "failed" | "on" {
  return atLeast(3, 4) ? "failed" : "on";
}

async function focusOpencodePane(windowId: string): Promise<void> {
  await tmux(["select-pane", "-t", `${windowTarget(windowId)}.0`]);
}

// How the agent pane is launched — its argv, its session flag, and the shell
// left behind when the agent exits — is the product's business. See
// `Profile.launch` in profile.ts.

function missingDirCommand(
  agentName: string,
  directory: string,
  sessionId: string,
): string {
  const msg = [
    "",
    "  This session's directory no longer exists:",
    `    ${directory}`,
    "",
    `  session: ${sessionId}`,
    "",
    "  Recreate the directory to resume, or remove the session from the",
    `  dashboard (✗) and start a new ${agentName} session elsewhere.`,
    "",
  ].join("\n");
  return shellLaunch({
    shell: cfg.shell,
    command: `printf '%s\\n' ${quoteArg(msg)}; read -r _`,
  });
}

/**
 * `remain-on-exit` can only be set once tmux has created the window, so a
 * command that fails immediately (a misconfigured agent binary exits in about a
 * millisecond) dies before the option applies and the tab-closing hook removes
 * the tab with no diagnostic. Holding the pane open from inside its own process
 * closes that gap: a non-zero exit waits for a key, a clean exit still lets the
 * tab close.
 */
function holdOpen(command: string): string {
  const wrapped = `${command} || { printf '\\n  exited with status %s\\n  press any key to close this tab\\n' "$?"; read -r _; }`;
  return shellLaunch({ shell: cfg.shell, command: wrapped });
}

export async function openSessionTab(
  sessionId: string,
  directory: string,
  title?: string,
): Promise<void> {
  await ensureSession();
  await withLock(`${P().name}-open`, async () => {
    const existing = await findWindowBySession(sessionId);
    if (existing) {
      await selectWindow(existing.windowId);
      return;
    }
    // A missing directory is reported inside the tab rather than left to the
    // agent to fail on, and the pane itself opens somewhere that exists.
    const dirOk = existsSync(directory);
    const launch = dirOk
      ? holdOpen(P().launch(directory, sessionId))
      : missingDirCommand(cfg.agentName, directory, sessionId);
    const cwd = dirOk ? directory : homedir();
    const windowId = await createTabWindow(cwd, launch);
    await tagWindow(windowId, sessionId, directory);
    if (title) await setWindowTitle(windowId, title);
    await splitShell(windowId, cwd);
    await tagPaneRoles(windowId);
    await focusOpencodePane(windowId);
    await selectWindow(windowId);
  });
}

export async function newSessionTab(directory: string): Promise<void> {
  await ensureSession();
  await withLock(`${P().name}-open`, async () => {
    const launch = holdOpen(P().launch(directory));
    const windowId = await createTabWindow(directory, launch);
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(windowId),
      cfg.opt.dir,
      directory,
    ]);
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(windowId),
      "remain-on-exit",
      holdValue(),
    ]);
    await setWindowTitle(windowId, `＋ ${basename(directory) || directory}`);
    await splitShell(windowId, directory);
    await tagPaneRoles(windowId);
    await focusOpencodePane(windowId);
    await selectWindow(windowId);
  });
}

export async function newBlankTab(directory: string): Promise<void> {
  await ensureSession();
  await withLock(`${P().name}-open`, async () => {
    const windowId = await createTabWindow(directory, cfg.shell);
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(windowId),
      cfg.opt.dir,
      directory,
    ]);
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(windowId),
      "remain-on-exit",
      holdValue(),
    ]);
    await setWindowTitle(windowId, `▫ shell`);
    await splitShell(windowId, directory);
    await tagPaneRoles(windowId);
    await focusOpencodePane(windowId);
    await selectWindow(windowId);
  });
}

export async function sniffPaneSessions(): Promise<
  Array<{ windowId: string; windowIndex: number; sessionId?: string; cwd?: string }>
> {
  const r = await tmux([
    "list-panes",
    "-s",
    "-t",
    cfg.session,
    "-F",
    `#{window_id}\t#{window_index}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}\t#{${cfg.opt.role}}`,
  ]);
  if (r.code !== 0) return [];
  const out: Array<{
    windowId: string;
    windowIndex: number;
    sessionId?: string;
    cwd?: string;
  }> = [];
  for (const line of r.stdout.split("\n").filter((l) => l.length > 0)) {
    const [windowId, windowIndex, , panePid, cwd, role] = line.split("\t");
    if (role === cfg.roles.shell) continue;
    if (!panePid) continue;
    const sessionId = await sniffSessionIdFromPid(Number(panePid));
    out.push({
      windowId: windowId ?? "",
      windowIndex: Number(windowIndex),
      sessionId,
      cwd,
    });
  }
  return out;
}

async function sniffSessionIdFromPid(pid: number): Promise<string | undefined> {
  const pids = [pid, ...(await childPids(pid))];
  for (const p of pids) {
    let cmdline = "";
    try {
      cmdline = await Bun.file(`/proc/${p}/cmdline`).text();
    } catch {
      continue;
    }
    const parts = cmdline.split("\0").filter((s) => s.length > 0);
    const hit = P().sniffSessionId(parts);
    if (hit) return hit;
  }
  return undefined;
}

async function childPids(pid: number): Promise<number[]> {
  const proc = Bun.spawn(["pgrep", "-P", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out
    .split("\n")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

export async function selectSessionWindow(sessionId: string): Promise<boolean> {
  const w = await findWindowBySession(sessionId);
  if (!w) return false;
  await selectWindow(w.windowId);
  return true;
}

/**
 * Resolve a ref the way the CLI and the recycle bin hand them over: either a
 * session id from any product (`ses_…` for opencode, a UUID for Claude Code) or
 * a tab number. Matching on the `ses_` prefix alone silently missed every
 * Claude Code session, which left its tab open when the session was deleted.
 */
export async function closeTab(ref: string): Promise<boolean> {
  const tabs = await listTabs();
  const byIndex = /^\d+$/.test(ref)
    ? tabs.find((t) => t.windowIndex === Number(ref))
    : undefined;
  const target = byIndex ?? tabs.find((t) => t.sessionId === ref);
  if (!target) return false;
  if (target.windowIndex === 0) return false;
  await tmux(["kill-window", "-t", windowTarget(target.windowId)]);
  return true;
}

export async function cleanDeadPanes(): Promise<number> {
  if (!(await sessionExists())) return 0;
  const r = await tmux([
    "list-panes",
    "-s",
    "-t",
    cfg.session,
    "-F",
    "#{pane_dead}\t#{pane_id}\t#{window_index}",
  ]);
  if (r.code !== 0) return 0;
  const dead = r.stdout
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => l.split("\t"))
    .filter(([isDead]) => isDead === "1");

  let removed = 0;
  for (const [, paneId, windowIndex] of dead) {
    if (!paneId) continue;
    const cmd =
      windowIndex === "0"
        ? ["respawn-pane", "-k", "-t", paneId, dashboardCommand()]
        : ["kill-pane", "-t", paneId];
    if (await tmuxOk(cmd)) removed += 1;
  }
  return removed;
}

export async function killSession(): Promise<void> {
  await tmux(["kill-session", "-t", cfg.session]);
}

export async function detachClient(): Promise<void> {
  await tmux(["detach-client", "-s", cfg.session]);
}

export async function claimUntaggedTabs(
  resolve: (directory: string, takenIds: Set<string>) => Promise<
    { id: string; title: string } | null
  >,
  titleOf?: (sessionId: string) => Promise<string | null>,
): Promise<number> {
  const tabs = await listTabs();
  const taken = new Set(
    tabs.filter((t) => t.sessionId).map((t) => t.sessionId as string),
  );
  const pending = tabs.filter(
    (t) => !t.sessionId && t.directory && t.windowIndex !== 0,
  );
  let claimed = 0;
  for (const t of pending) {
    const hit = await resolve(t.directory as string, taken);
    if (!hit) continue;
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(t.windowId),
      cfg.opt.session,
      hit.id,
    ]);
    await setWindowTitle(t.windowId, hit.title);
    taken.add(hit.id);
    claimed++;
  }

  if (titleOf) {
    for (const t of tabs) {
      if (!t.sessionId || t.windowIndex === 0) continue;
      const cur = await tmux([
        "display-message",
        "-p",
        "-t",
        windowTarget(t.windowId),
        "#{window_name}",
      ]);
      const name = cur.stdout.trim();
      if (name !== cfg.agentName && name !== "zsh" && name !== "bash") continue;
      const title = await titleOf(t.sessionId);
      if (title) await setWindowTitle_safe(t.windowId, title);
    }
  }
  return claimed;
}

async function setWindowTitle_safe(windowId: string, title: string) {
  await setWindowTitle(windowId, title);
}

export async function adoptRuntimeSessions(
  titleOf: (sessionId: string) => Promise<string | null>,
): Promise<number> {
  const sniffed = await sniffPaneSessions();
  const tabs = await listTabs();
  const byWindow = new Map(tabs.map((t) => [t.windowId, t]));
  let adopted = 0;
  for (const s of sniffed) {
    if (!s.sessionId || s.windowIndex === 0) continue;
    const tab = byWindow.get(s.windowId);
    if (!tab) continue;
    if (tab.sessionId === s.sessionId) continue;
    await tmux([
      "set-option",
      "-wq",
      "-t",
      windowTarget(s.windowId),
      cfg.opt.session,
      s.sessionId,
    ]);
    if (s.cwd) {
      await tmux([
        "set-option",
        "-wq",
        "-t",
        windowTarget(s.windowId),
        cfg.opt.dir,
        s.cwd,
      ]);
    }
    const title = await titleOf(s.sessionId);
    if (title) await setWindowTitle(s.windowId, title);
    adopted++;
  }
  return adopted;
}

export async function closeTabByWindowId(windowId: string): Promise<boolean> {
  const tabs = await listTabs();
  const target = tabs.find((t) => t.windowId === windowId);
  if (!target || target.windowIndex === 0) return false;
  await tmux(["kill-window", "-t", windowTarget(windowId)]);
  return true;
}

const WIN_STATUS_FORMAT = "#[fg=colour245,bg=colour237] #I #W ";
const WIN_STATUS_CURRENT_FORMAT =
  "#[fg=colour237,bg=colour39]#[fg=colour16,bg=colour39,bold] #I  #W #[fg=colour39,bg=colour237]#[default]";

export async function applyWindowFormats(): Promise<void> {
  const r = await tmux([
    "list-windows",
    "-t",
    cfg.session,
    "-F",
    "#{window_id}",
  ]);
  const ids = r.stdout.split("\n").filter((l) => l.length > 0);
  for (const id of ids) {
    await tmux([
      "set-option",
      "-w",
      "-t",
      id,
      "window-status-format",
      WIN_STATUS_FORMAT,
    ]);
    await tmux([
      "set-option",
      "-w",
      "-t",
      id,
      "window-status-current-format",
      WIN_STATUS_CURRENT_FORMAT,
    ]);
    await tmux(["set-option", "-w", "-t", id, "window-status-separator", ""]);
    await tmux(["set-option", "-w", "-t", id, "automatic-rename", "off"]);
  }
}

export async function reapplyConfig(): Promise<void> {
  if (!(await sessionExists())) return;
  await applySessionOptions();
  await applyWindowFormats();
}

/**
 * Recover from a swept socket: kill the unreachable server and start over.
 * Returns true when a restart happened and the caller may continue as usual.
 *
 * Only this process's *own* server is considered (`$TMUX`), and only the one
 * this tool's session lives in — a server started by hand in a terminal, or
 * belonging to another tool, is never touched.
 *
 * After the kill, the socket directory is forced back to our own path: with
 * `$TMUX` still naming the legacy directory, the rest of this process would
 * otherwise start a new server right back under `/tmp`, where the same sweeper
 * will take it again.
 */
export async function recoverOrphanedServer(): Promise<boolean> {
  const pid = orphanedServerPid();
  if (pid === null) return false;
  // Log the panes before the server takes them down; this is the only notice
  // the user gets about work that is about to stop.
  const doomed = await panePidsOf(pid);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
  // Wait for the old server to let go of the session before a new one is
  // started; it has to tear down every pane, which can take a moment.
  for (let i = 0; i < 50; i++) {
    if (!pidAlive(pid)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  ownServerPid = null;
  resolvedSocketDir = dirOf(stateSocketDir());
  if (doomed.length > 0) {
    process.stderr.write(
      `note: restarted from a swept tmux socket (server ${pid}); ${doomed.length} pane process(es) were stopped: ` +
        `${doomed.slice(0, 5).join(", ")}${doomed.length > 5 ? ", …" : ""}\n`,
    );
  } else {
    process.stderr.write(`note: restarted from a swept tmux socket (server ${pid})\n`);
  }
  return true;
}

/**
 * Pane pids of the server `pid`, read straight from `/proc`: this runs when
 * the server cannot be reached over its socket, and a lost socket is exactly
 * when we want to know what is inside. Children of the server, minus the
 * server's own `tmux` grandchildren, is the best available approximation —
 * each pane leads its own process group.
 */
async function panePidsOf(pid: number): Promise<number[]> {
  const pids = await childPids(pid);
  const out: number[] = [];
  for (const p of pids) {
    let cmdline = "";
    try {
      cmdline = await Bun.file(`/proc/${p}/cmdline`).text();
    } catch {
      continue;
    }
    const argv0 = cmdline.split("\0")[0] ?? "";
    if (basename(argv0) === "tmux") continue;
    out.push(p);
  }
  return out;
}

export async function attach(): Promise<void> {
  // Recovery must come first: the dashboard's own server may have lost its
  // socket path (see `socketDir`), and then neither a session check nor the
  // attach itself can reach it. `recoverOrphanedServer` is a no-op when the
  // server we came from is a plain terminal session rather than ours.
  await recoverOrphanedServer();
  await ensureSession();
  await reapplyConfig();
  const ctx = resolveAttachContext();
  // Inside the dashboard's own session, there is nothing to attach to: the
  // terminal already shows something. Select the home tab, which is what an
  // attach request from within the session means.
  if (ctx.kind === "inside-own") {
    await selectWindow("home");
    return;
  }
  if (ctx.kind === "inside-other") {
    const proc = spawnTmux(["switch-client", "-t", cfg.session], "inherit");
    await proc.exited;
    return;
  }
  const proc = spawnTmux(["attach-session", "-t", cfg.session], "inherit");
  await proc.exited;
}
