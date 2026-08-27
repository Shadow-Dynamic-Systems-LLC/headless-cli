import { statSync } from "node:fs";
import { join } from "node:path";
import { quoteCommand } from "./shell.js";
import type { BuiltCommand, Env } from "./types.js";

// Terminal-multiplexer backends for interactive sessions. tmux is the default;
// boo (https://github.com/coder/boo) is a screen-style multiplexer that parses
// every session through libghostty's VT core, so detached sessions keep exact
// screen state and answer terminal queries without an attached client.

export type MuxId = "tmux" | "boo";

export interface MuxSessionRow {
  name: string;
  createdSeconds: number;
  activitySeconds: number;
  paneDead: string;
  workDir: string | undefined;
}

export interface Mux {
  id: MuxId;
  newSession(sessionName: string, startDir: string, command: BuiltCommand): BuiltCommand;
  wake(sessionName: string): BuiltCommand;
  pasteText(sessionName: string, text: string, bufferName: string): BuiltCommand[];
  submit(sessionName: string): BuiltCommand;
  attach(sessionName: string): BuiltCommand;
  attachAll(sessionNames: string[]): BuiltCommand[];
  rename(sourceName: string, targetName: string): BuiltCommand;
  kill(sessionName: string): BuiltCommand;
  list(): BuiltCommand;
  parseList(stdout: string, env: Env): MuxSessionRow[];
  isEmptyListError(stderr: string): boolean;
  isMissingSessionError(stderr: string): boolean;
}

const tmuxMux: Mux = {
  id: "tmux",
  newSession: (sessionName, startDir, command) => ({
    command: "tmux",
    args: ["new-session", "-d", "-s", sessionName, "-c", startDir, quoteCommand(command)],
  }),
  wake: (sessionName) => ({ command: "tmux", args: ["send-keys", "-t", sessionName, "Space", "BSpace"] }),
  pasteText: (sessionName, text, bufferName) => [
    { command: "tmux", args: ["set-buffer", "-b", bufferName, text] },
    { command: "tmux", args: ["paste-buffer", "-d", "-b", bufferName, "-t", sessionName] },
  ],
  submit: (sessionName) => ({ command: "tmux", args: ["send-keys", "-t", sessionName, "Enter"] }),
  attach: (sessionName) => ({ command: "env", args: ["-u", "TMUX", "tmux", "attach-session", "-t", sessionName] }),
  attachAll: (sessionNames) => {
    if (sessionNames.length === 0) return [];
    if (sessionNames.length === 1) return [tmuxMux.attach(sessionNames[0] as string)];
    const aggregatorName = `headless-attach-${process.pid}`;
    const attachShellCommand = (sessionName: string) => quoteCommand(tmuxMux.attach(sessionName));
    const [firstSession, ...remainingSessions] = sessionNames as [string, ...string[]];
    return [
      { command: "tmux", args: ["new-session", "-d", "-s", aggregatorName, attachShellCommand(firstSession)] },
      ...remainingSessions.map((sessionName) => ({
        command: "tmux",
        args: ["split-window", "-t", aggregatorName, attachShellCommand(sessionName)],
      })),
      { command: "tmux", args: ["select-layout", "-t", aggregatorName, "tiled"] },
      {
        command: "tmux",
        args: ["set-hook", "-t", aggregatorName, "client-detached", `kill-session -t ${aggregatorName}`],
      },
      tmuxMux.attach(aggregatorName),
    ];
  },
  rename: (sourceName, targetName) => ({ command: "tmux", args: ["rename-session", "-t", sourceName, targetName] }),
  kill: (sessionName) => ({ command: "tmux", args: ["kill-session", "-t", sessionName] }),
  list: () => ({
    command: "tmux",
    args: [
      "list-sessions",
      "-F",
      "#{session_name}\t#{session_created}\t#{window_activity}\t#{pane_dead}\t#{pane_current_path}",
    ],
  }),
  parseList: (stdout) =>
    stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, createdRaw, activityRaw, paneDead = "0", workDirRaw = ""] = line.split("\t");
        const createdSeconds = parseEpochSeconds(createdRaw ?? "");
        const activitySeconds = parseEpochSeconds(activityRaw ?? "");
        if (createdSeconds === undefined || activitySeconds === undefined) return undefined;
        return {
          name: name?.trim() ?? "",
          createdSeconds,
          activitySeconds,
          paneDead: paneDead.trim(),
          workDir: workDirRaw.trim() || undefined,
        };
      })
      .filter((row): row is MuxSessionRow => row !== undefined),
  isEmptyListError: (stderr) => stderr.includes("no server running"),
  isMissingSessionError: (stderr) => stderr.includes("can't find session") || stderr.includes("no server running"),
};

const booMux: Mux = {
  id: "boo",
  // boo takes argv after `--`; run through sh -c so env prefixes, stdin
  // redirection, and quoting behave exactly as they do under tmux.
  newSession: (sessionName, startDir, command) => ({
    command: "boo",
    args: ["new", sessionName, "-d", "--cwd", startDir, "--", "sh", "-c", quoteCommand(command)],
  }),
  wake: (sessionName) => ({ command: "boo", args: ["send", sessionName, "--key", "Space,Backspace"] }),
  pasteText: (sessionName, text) => [{ command: "boo", args: ["send", sessionName, "--text", text] }],
  submit: (sessionName) => ({ command: "boo", args: ["send", sessionName, "--key", "Enter"] }),
  attach: (sessionName) => ({ command: "boo", args: ["attach", sessionName] }),
  // boo runs one window per session and has no splits, so tiling needs an outer
  // multiplexer: zellij takes the whole layout as one KDL string, one pane per
  // boo attach. ponytail: swap this for herdr if the tiles need agent-aware
  // panes (prompt/wait/read) rather than plain terminals.
  attachAll: (sessionNames) => {
    if (sessionNames.length === 0) return [];
    if (sessionNames.length === 1) return [booMux.attach(sessionNames[0] as string)];
    return [
      {
        command: "zellij",
        args: [
          "--session",
          `headless-attach-${process.pid}`,
          "--layout-string",
          zellijBooLayout(sessionNames),
        ],
      },
    ];
  },
  rename: (sourceName, targetName) => ({ command: "boo", args: ["rename", sourceName, targetName] }),
  kill: (sessionName) => ({ command: "boo", args: ["kill", sessionName] }),
  list: () => ({ command: "boo", args: ["ls", "--json"] }),
  parseList: (stdout, env) => {
    let rows: unknown;
    try {
      rows = JSON.parse(stdout);
    } catch {
      return [];
    }
    if (!Array.isArray(rows)) return [];
    const nowSeconds = Math.floor(Date.now() / 1000);
    return rows.flatMap((row) => {
      if (typeof row !== "object" || row === null) return [];
      const { name, idle_ms: idleMs } = row as { name?: unknown; idle_ms?: unknown };
      if (typeof name !== "string" || !name) return [];
      const idleSeconds = typeof idleMs === "number" && idleMs >= 0 ? Math.floor(idleMs / 1000) : 0;
      const activitySeconds = nowSeconds - idleSeconds;
      return [
        {
          name,
          createdSeconds: booSessionCreatedSeconds(name, env) ?? activitySeconds,
          activitySeconds,
          // boo reaps a session when its command exits, so a listed session is live.
          paneDead: "0",
          // ponytail: boo does not report the session cwd, so native-transcript
          // activity is skipped for boo sessions in `--list`. Teach boo to report
          // it (or record it at launch) if listing state accuracy matters.
          workDir: undefined,
        },
      ];
    });
  },
  isEmptyListError: () => false,
  isMissingSessionError: (stderr) => stderr.includes("no session matching"),
};

export function resolveMux(env: Env, override?: MuxId): Mux {
  const id = override ?? parseMuxId(env.HEADLESS_MUX);
  return id === "boo" ? booMux : tmuxMux;
}

export function parseMuxId(value: string | undefined): MuxId | undefined {
  if (value === "tmux" || value === "boo") return value;
  return undefined;
}

// Session names are validated against [A-Za-z0-9_.-] before they reach here,
// so KDL quoting reduces to wrapping each name in double quotes.
function zellijBooLayout(sessionNames: string[]): string {
  const panes = sessionNames
    .map((sessionName) => `    pane command="boo" {\n        args "attach" "${sessionName}"\n    }`)
    .join("\n");
  return `layout {\n${panes}\n}\n`;
}

function parseEpochSeconds(value: string): number | undefined {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

// boo keeps one control socket per session under $BOO_DIR, else
// $XDG_RUNTIME_DIR/boo, else /tmp/boo-<uid>. Its mtime is the session start.
function booSessionCreatedSeconds(sessionName: string, env: Env): number | undefined {
  const runtimeDir = env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "boo") : undefined;
  const uidDir = `/tmp/boo-${process.getuid?.() ?? 0}`;
  for (const dir of [env.BOO_DIR, runtimeDir, uidDir]) {
    if (!dir) continue;
    try {
      return Math.floor(statSync(join(dir, `${sessionName}.sock`)).mtimeMs / 1000);
    } catch {
      continue;
    }
  }
  return undefined;
}
