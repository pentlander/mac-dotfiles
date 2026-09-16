import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

const dotfiles = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const jpr = path.join(dotfiles, ".config/fish/functions/jpr.fish");
const jmrg = path.join(dotfiles, ".config/fish/functions/jmrg.fish");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-fish-"));
  const bin = path.join(root, "bin");
  const log = path.join(root, "events.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "jj"), `#!/bin/sh
args="$*"
case "$args" in
  "git remote list") printf 'origin git@github.com:owner/repo.git\\n' ;;
  bookmark\\ list*) printf 'push-abc\\n' ;;
  log*description.remove_prefix*) printf 'Test body' ;;
  log*description.first_line*) printf 'Test title' ;;
  log*) printf 'abc' ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh
args="$*"
case "$args" in
  "pr list"*) printf 'https://github.com/owner/repo/pull/42\\n' ;;
  *"--jq .title"*) printf 'Test title\\n' ;;
  *"--jq .body"*) printf 'Test body\\n' ;;
  *"--jq .url"*) printf 'https://github.com/owner/repo/pull/42\\n' ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "pi-workflow-event"), `#!/bin/sh
printf '%s\\n' "$*" >> "$WORKFLOW_TEST_LOG"
`, { mode: 0o755 });
  return { root, bin, log };
}

function runFish(functionFile, invocation, setup) {
  execFileSync("fish", ["-c", `source ${JSON.stringify(functionFile)}; ${invocation}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${setup.bin}:/opt/homebrew/bin:/usr/bin:/bin`,
      CMUX_WORKSPACE_ID: "workspace-test",
      WORKFLOW_TEST_LOG: setup.log,
    },
  });
  return fs.readFileSync(setup.log, "utf8").trim().split("\n").filter(Boolean);
}

test("jpr emits an unchanged PR event after a successful check", () => {
  const setup = fixture();
  const events = runFish(jpr, "jpr", setup);
  assert.deepEqual(events, [
    "pr --action unchanged --repo owner/repo --url https://github.com/owner/repo/pull/42 --branch push-abc --change abc",
  ]);
});

test("jmrg emits merged PR and resulting jj state events", () => {
  const setup = fixture();
  const events = runFish(jmrg, "jmrg", setup);
  assert.deepEqual(events, [
    "pr --action merged --repo owner/repo --url https://github.com/owner/repo/pull/42 --branch push-abc --change abc",
    "jj-state --reason rebase",
  ]);
});
