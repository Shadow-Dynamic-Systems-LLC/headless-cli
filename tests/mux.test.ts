import assert from "node:assert/strict";
import test from "node:test";

import { runCli } from "../src/cli.ts";
import { resolveMux } from "../src/mux.ts";

test("--mux boo routes session commands to boo", async () => {
  const stdout: string[] = [];
  const code = await runCli(["claude", "--boo", "--prompt", "hi", "--print-command", "--name", "demo"], {
    env: { ...process.env, HEADLESS_MUX: undefined },
    stdout: (text) => stdout.push(text),
    stderr: () => {},
  });

  assert.equal(code, 0);
  const command = stdout.join("");
  assert.match(command, /^boo new headless-claude-demo -d --cwd /);
  assert.match(command, / -- sh -c /);
});

test("HEADLESS_MUX selects the backend when no flag is given", () => {
  assert.equal(resolveMux({ HEADLESS_MUX: "boo" }).id, "boo");
  assert.equal(resolveMux({ HEADLESS_MUX: undefined }).id, "tmux");
  assert.equal(resolveMux({ HEADLESS_MUX: "boo" }, "tmux").id, "tmux");
});

test("boo listings map idle time onto last activity and stay live", () => {
  const boo = resolveMux({ HEADLESS_MUX: "boo" });
  const rows = boo.parseList(
    '[{"name":"headless-claude-demo","attached":false,"idle_ms":5000,"unread":true,"bell_idle_ms":-1,"title":"claude"}]',
    {},
  );

  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.name, "headless-claude-demo");
  assert.equal(row.paneDead, "0");
  const idleSeconds = Math.floor(Date.now() / 1000) - row.activitySeconds;
  assert.ok(idleSeconds >= 4 && idleSeconds <= 7, `idle seconds out of range: ${idleSeconds}`);
});

test("boo tiles multiple sessions through a zellij layout", () => {
  const boo = resolveMux({}, "boo");
  const [single] = boo.attachAll(["headless-claude-a"]);
  assert.deepEqual(single, { command: "boo", args: ["attach", "headless-claude-a"] });

  const commands = boo.attachAll(["headless-claude-a", "headless-codex-b"]);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.command, "zellij");
  const layout = commands[0]!.args.at(-1) ?? "";
  assert.match(layout, /pane command="boo" \{\n\s+args "attach" "headless-claude-a"/);
  assert.match(layout, /args "attach" "headless-codex-b"/);
});
