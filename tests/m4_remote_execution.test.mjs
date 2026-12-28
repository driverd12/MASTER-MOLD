import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildIsolatedExecutionPlan, buildRemoteExecutionCommand } from "../dist/execution_isolation.js";

// OpenSSH joins the command arguments with spaces, then the remote user's
// shell parses the resulting command string. Executing argv directly here
// would incorrectly make the old unquoted /bin/sh -lc invocation pass.
const sshStub = `
ssh() {
  printf '%s\\0' "$@" >&3
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --) shift; break ;;
      -o) shift 2 ;;
      -T) shift ;;
      *) break ;;
    esac
  done
  [ "$1" = 'fixture-m4' ] || return 90
  shift
  export SIDE=remote
  /bin/sh -c "$*"
}
`;

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "m4-command-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, "Agentic Playground", "Operator's $SIDE [test]");
  mkdirSync(workspace, { recursive: true });
  function execute(script) {
    const cmd = buildRemoteExecutionCommand({ ssh_destination: "fixture-m4", script });
    assert.match(cmd, /^ssh /);
    const result = spawnSync("/bin/sh", ["-c", sshStub + cmd], {
      cwd: home, env: { HOME: home, PATH: "", SIDE: "local" },
      stdio: ["ignore", "pipe", "pipe", "pipe"], encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const argv = result.output[3].split("\0").slice(0, -1);
    return { ...result, argv };
  }
  function inWorkspace(command, directory = workspace) {
    return execute(buildIsolatedExecutionPlan({
      base_workspace: directory, command, task_id: "fixture", isolation_mode: "none",
    }).script);
  }
  return { execute, inWorkspace, workspace };
}

test("M4 execution preserves a quoted absolute workspace and a multiline command through both shells", t => {
  const { inWorkspace, workspace } = fixture(t);
  const result = inWorkspace([
    'printf "%s\\n" "$SIDE" "$PWD"',
    `printf '%s\\n' 'literal $SIDE; $(printf expanded) "quotes"' "it's here"`,
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "remote", workspace, 'literal $SIDE; $(printf expanded) "quotes"', "it's here", "",
  ].join("\n"));
  assert.equal(result.argv.at(-2), "fixture-m4");
  assert.match(result.argv.at(-1), /^\/bin\/sh -lc /);
  assert.deepEqual(result.argv.slice(0, -2), [
    "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=6", "--",
  ]);
});

test("the SSH command propagates the remote script's nonzero exit status", t => {
  // With the original quoting, the remote shell parsed 37 as $0 and ran
  // /bin/sh -lc exit, reporting success instead of the requested failure.
  assert.equal(fixture(t).execute("exit 37").status, 37);
});

test("a missing M4 workspace fails before the workload can run in the login directory", t => {
  const { inWorkspace, workspace } = fixture(t);
  const result = inWorkspace("printf 'unexpected execution'", join(workspace, "missing directory"));
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /missing directory/);
});
