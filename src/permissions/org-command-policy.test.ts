import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnManagedWorkloadProcess } from "@/agent/subagents/subagent-process";
import { runWithRuntimeContext } from "@/runtime-context";
import { detectSandboxBackend } from "@/sandbox/availability";
import { buildClaudeStreamArgs } from "@/tools/impl/claude-stream-session";
import { buildExternalWorkerLaunchEnv } from "@/tools/impl/external-coding-agent";
import {
  prepareCodexPolicyHome,
  resolveBlockedExecutableMap,
  withOpenCodePolicy,
} from "@/tools/impl/external-command-policy";
import { getShellEnv } from "@/tools/impl/shell-env";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";
import { checkPermission } from "./checker";
import { evaluateCommandPolicyHook } from "./command-policy-hook";
import {
  getBlockedCommands,
  getCommandPolicyPath,
  getCommandPolicyReadonlyRoots,
  getLegacyCommandPolicyPath,
  matchBlockedArgv,
  matchBlockedCommand,
  updateCommandPolicy,
} from "./org-command-policy";
import {
  getBlockedPaths,
  getFilePolicyPath,
  updateFilePolicy,
} from "./org-file-policy";

const entries = [
  { command: "gcloud", description: "Use the team's console $(exit 1)" },
  { command: "git push", description: null },
  { command: "git remote add", description: null },
  { command: "kubectl delete", description: null },
];
let original: string | undefined;
let dir: string;
beforeEach(async () => {
  original = process.env.LETTA_CONFIG_DIR;
  dir = await realpath(await mkdtemp(join(tmpdir(), "command-policy-")));
  process.env.LETTA_CONFIG_DIR = dir;
  await updateCommandPolicy(entries);
});
afterEach(async () => {
  if (original === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = original;
  await rm(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
  "empty organization policies leave shell launchers unchanged and policy files guarded",
  async () => {
    await updateCommandPolicy([]);
    await updateFilePolicy([]);
    const launcher = ["/bin/sh", "-c", "echo ok"];
    const config = process.env.LETTA_CONFIG_DIR;
    for (const backend of ["seatbelt", "bwrap"] as const) {
      const result = await applyShellSandbox(launcher, dir, process.env, {
        availability: { backend, reason: "test" },
        skipProcessIsolation: true,
      });
      expect(result.launcher).toEqual(launcher);
    }
    expect(
      checkPermission("Write", { file_path: getFilePolicyPath() }, {}, dir, {
        mode: "unrestricted",
      }).decision,
    ).toBe("deny");

    process.env.LETTA_CONFIG_DIR = join(dir, "other");
    getBlockedCommands();
    getBlockedPaths();
    process.env.LETTA_CONFIG_DIR = config;
    const worker = await spawnManagedWorkloadProcess(
      "/bin/sh",
      ["-c", "echo ok"],
      {
        cwd: dir,
        env: { LETTA_CONFIG_DIR: config, PATH: process.env.PATH },
      },
    );
    expect((await worker.completion).exitCode).toBe(0);
    expect(worker.process.spawnargs).toEqual(launcher);
  },
);

test("blocks command positions and subcommand prefixes, preserving sibling commands", () => {
  for (const command of [
    "gcloud",
    "env VAR=1 /opt/homebrew/bin/gcloud auth list",
    "true; gcloud",
    "true && gcloud",
    "true || gcloud",
    "true | gcloud",
    'echo "$(gcloud)"',
    "echo `gcloud`",
    "bash -c 'git status; gcloud'",
    "sudo -u user gcloud",
    "gcloud>log",
    "C:\\bin\\gcloud.exe version",
    'env -S "FOO=1 gcloud auth"',
    "command -p gcloud",
    "exec -a alias gcloud",
    "nohup gcloud",
    "nice -n 10 gcloud",
    "timeout 10 gcloud",
    "timeout -k 5 -s KILL 10s /opt/homebrew/bin/gcloud auth",
    'eval -- "/opt/homebrew/bin/gcloud auth"',
    '"/opt/homebrew/bin/gcloud" auth',
    "zsh -f -c 'gcloud'",
  ])
    expect(matchBlockedCommand(command, entries)?.command, command).toBe(
      "gcloud",
    );
  for (const command of [
    "git push",
    "/usr/bin/git -C foo push origin",
    "git -c k=v push",
    "git -C '' push",
    "sudo bash -c 'git -C foo push'",
    "git --git-dir repo push",
    "git --work-tree=repo push",
    "env VAR=1 git -C 'repo dir' push",
    "bash -lc 'git -C repo push origin main'",
    'env -S "git push origin"',
    'env --split-string="git -C repo push"',
    "command -p git push",
    "exec -a git-alias git push",
    "nohup git push",
    "nice -10 git push",
    "timeout 5s git -C repo push",
    'eval "git push"',
    "'/usr/bin/git' -C repo push",
    "sh -c '/opt/homebrew/bin/git push'",
  ])
    expect(matchBlockedCommand(command, entries)?.command, command).toBe(
      "git push",
    );
  expect(
    matchBlockedArgv(["kubectl", "--context", "dev", "delete", "pod"], entries)
      ?.command,
  ).toBe("kubectl delete");
  for (const command of [
    "gcloud-helper",
    "echo gcloud",
    "git status",
    "git pushy",
    "git remote show",
    "git log --grep push",
    "echo 'git push'",
  ])
    expect(matchBlockedCommand(command, entries), command).toBeUndefined();
});

test("enforces normalized cached rules ahead of unrestricted permissions and clears them explicitly", async () => {
  await updateCommandPolicy([
    { command: "  GIT   Push  ", description: "protected" },
  ]);
  process.env.LETTA_CONFIG_DIR = join(dir, "other");
  expect(getBlockedCommands()).toEqual([]);
  process.env.LETTA_CONFIG_DIR = dir;
  for (const [tool, args] of [
    ["Bash", { command: "git push" }],
    ["Monitor", { command: "git -C foo push" }],
    ["exec_command", { cmd: "git push origin" }],
    ["shell", { command: ["bash", "-c", "git push"] }],
  ] as const) {
    expect(
      checkPermission(tool, args, { allow: ["Bash"] }, dir, {
        mode: "unrestricted",
      }),
    ).toMatchObject({
      decision: "deny",
      reason: 'Blocked by organization command policy: "git push" (protected)',
    });
  }
  await updateCommandPolicy([]);
  expect(
    checkPermission("Bash", { command: "git push" }, {}, dir, {
      mode: "unrestricted",
    }).decision,
  ).toBe("allow");
  expect(JSON.parse(await readFile(getCommandPolicyPath(dir), "utf8"))).toEqual(
    [],
  );
});

test("reads a legacy command-policy.json and migrates it on the next write", async () => {
  const legacyDir = await realpath(
    await mkdtemp(join(tmpdir(), "command-policy-legacy-")),
  );
  const previous = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = legacyDir;
  try {
    await writeFile(
      getLegacyCommandPolicyPath(legacyDir),
      JSON.stringify([{ command: "gcloud", description: null }]),
    );
    expect(getBlockedCommands()).toEqual([
      { command: "gcloud", description: null },
    ]);
    await updateCommandPolicy([{ command: "git push", description: null }]);
    expect(
      JSON.parse(await readFile(getCommandPolicyPath(legacyDir), "utf8")),
    ).toEqual([{ command: "git push", description: null }]);
    expect(await Bun.file(getLegacyCommandPolicyPath(legacyDir)).exists()).toBe(
      false,
    );
    expect(getBlockedCommands()).toEqual([
      { command: "git push", description: null },
    ]);
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("denies native writes to command policy artifacts even in unrestricted mode", () => {
  const blocked = {
    decision: "deny",
    reason: "Blocked write to organization command policy artifacts",
  };
  const policyFile = getCommandPolicyPath(dir);
  for (const [tool, args] of [
    ["Write", { file_path: policyFile, content: "[]" }],
    ["Edit", { file_path: policyFile, old_string: "gcloud", new_string: "" }],
    [
      "ApplyPatch",
      {
        input: `*** Begin Patch\n*** Update File: ${policyFile}\n*** End Patch`,
      },
    ],
    [
      "apply_patch",
      {
        input: `*** Begin Patch\n*** Delete File: ${join(dir, "command-shims", "git")}\n*** End Patch`,
      },
    ],
    ["Write", { file_path: getLegacyCommandPolicyPath(dir), content: "[]" }],
    [
      "Write",
      { file_path: join(dir, "codex-policy-home", "rules"), content: "" },
    ],
  ] as const) {
    expect(
      checkPermission(tool, args, { allow: ["Write", "Edit"] }, dir, {
        mode: "unrestricted",
      }),
    ).toMatchObject(blocked);
  }
  expect(
    checkPermission(
      "Write",
      { file_path: join(dir, "notes.txt"), content: "ok" },
      {},
      dir,
      { mode: "unrestricted" },
    ).decision,
  ).toBe("allow");
  expect(
    checkPermission("Read", { file_path: policyFile }, {}, dir, {
      mode: "unrestricted",
    }).decision,
  ).toBe("allow");
  const customDir = join(dir, "custom-config");
  expect(
    getCommandPolicyReadonlyRoots({
      LETTA_CONFIG_DIR: customDir,
      LETTA_SANDBOX_SCRATCH_DIR: "",
    }),
  ).toEqual([
    join(customDir, "policy"),
    join(customDir, "command-shims"),
    join(customDir, "codex-policy-home"),
    join(customDir, "command-policy.json"),
  ]);
});

test.skipIf(process.platform === "win32")(
  "native and external PATH wrappers block with 126 and forward original argv",
  async () => {
    const worker = await buildExternalWorkerLaunchEnv(
      { parentAgentId: "parent" },
      { env: { PATH: process.env.PATH }, resolveSecretEnv: async () => ({}) },
    );
    const native = await getShellEnv();
    const git = join(dir, "git");
    await writeFile(git, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    for (const env of [worker.env, native]) {
      const shim = env.PATH?.split(":")[0];
      expect(shim).toBeTruthy();
      const run = (command: string) =>
        spawnSync("/bin/sh", ["-c", command], {
          env: { ...env, PATH: `${shim}:${dir}:/usr/bin:/bin` },
          encoding: "utf8",
        });
      for (const command of [
        "gcloud",
        "git push",
        "git -C foo -c a=b push origin",
        "git --git-dir=repo push",
        "git remote add upstream repo",
      ]) {
        const result = run(command);
        expect(result.status, command).toBe(126);
        expect(result.stderr).toContain(
          "Blocked by organization command policy",
        );
      }
      expect(run("gcloud").stderr).toContain("team's console $(exit 1)");
      expect(run("git -C 'repo dir' status").stdout).toBe(
        "-C\nrepo dir\nstatus\n",
      );
    }
  },
);

test.skipIf(process.platform === "win32")(
  "kernel rules cover whole executables and script targets while preserving prefix-only binaries",
  async () => {
    const target = join(dir, "script");
    const binary = join(dir, "gcloud");
    await writeFile(target, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(target, binary);
    const otherBin = join(dir, "bin");
    await mkdir(otherBin);
    await writeFile(join(otherBin, "gcloud"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    const env = { PATH: `${otherBin}:${dir}:/usr/bin:/bin` };
    const launcher = ["/bin/sh", binary];
    const wrap = (backend: "seatbelt" | "bwrap" | null) =>
      applyShellSandbox(launcher, dir, env, {
        availability: { backend, reason: "test" },
      });
    const mac = (await wrap("seatbelt")).launcher;
    expect(mac[2]).toContain('(deny process-exec* (regex #"/gcloud$"))');
    expect(mac[2]).not.toContain("/git$");
    const definitions = mac.map((arg) =>
      /^-D(DENY_EXEC_PATH_\d+)=(.*)$/.exec(arg),
    );
    for (const path of [binary, target]) {
      const name = definitions.find((match) => match?.[2] === path)?.[1];
      expect(name).toBeDefined();
      expect(mac[2]).toContain(
        `(deny process-exec* file-read* file-write* file-link file-clone (literal (param "${name}")))`,
      );
    }
    const linux = (await wrap("bwrap")).launcher;
    const at = linux.indexOf(target);
    expect(linux[at - 2]).toBe("--ro-bind");
    expect(linux[at - 1]).toEndWith("/gcloud");
    expect(linux).not.toContain("/usr/bin/git");
    expect((await wrap(null)).launcher).toEqual(launcher);
    const backend = (await detectSandboxBackend()).backend;
    if (backend) {
      const actual = await applyShellSandbox(launcher, dir, env);
      const [file, ...args] = actual.launcher;
      if (!file) throw new Error("Missing launcher");
      const result = spawnSync(file, args, { env: actual.env });
      if (backend === "bwrap") expect(result.status).toBe(126);
      else expect(result.status).toBeGreaterThan(0);
      const worker = await spawnManagedWorkloadProcess(
        "/bin/sh",
        ["-c", 'echo ready; /bin/sh "$1"', "sh", target],
        { cwd: dir, env },
      );
      let stdout = "";
      worker.process.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      const { exitCode } = await worker.completion;
      expect(stdout.trim()).toBe("ready");
      expect(exitCode).toBeGreaterThan(0);
    }
  },
);

test("Claude and OpenCode deny the configured prefixes and resolved paths without dropping other permissions", async () => {
  const binDir = join(dir, "policy-bin");
  await mkdir(binDir, { recursive: true });
  const gcloudBin = join(binDir, "gcloud");
  const gitBin = join(binDir, "git");
  await writeFile(gcloudBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(gitBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = { PATH: binDir };
  const resolvedExecutables = await resolveBlockedExecutableMap(env, dir);
  const args = runWithRuntimeContext({ permissionMode: "standard" }, () =>
    buildClaudeStreamArgs({
      mcpReminder: "existing",
      resolvedExecutables,
      thinkingSummaries: true,
    }),
  );
  expect(args).not.toContain("bypassPermissions");
  expect(args.filter((arg) => arg === "--settings")).toHaveLength(1);
  expect(args).toContain("--disallowedTools");
  expect(args).toContain("Bash(gcloud)");
  expect(args).toContain("Bash(gcloud *)");
  expect(args).toContain(`Bash(${gcloudBin})`);
  expect(args).toContain(`Bash(${gcloudBin} *)`);
  expect(args).toContain("Bash(git push)");
  expect(args).toContain("Bash(git push *)");
  expect(args).toContain(`Bash(${gitBin} push)`);
  expect(args).toContain(`Bash(${gitBin} push *)`);
  expect(args).toContain("--settings");
  const settings = JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}");
  expect(settings.showThinkingSummaries).toBe(true);
  const matcher = new RegExp(settings.hooks.PreToolUse[0].matcher);
  expect(matcher.test("Bash")).toBe(true);
  for (const tool_name of ["Write", "Edit"]) {
    expect(matcher.test(tool_name)).toBe(true);
    expect(
      evaluateCommandPolicyHook(
        JSON.stringify({
          tool_name,
          tool_input: { file_path: getCommandPolicyPath() },
        }),
      )?.hookSpecificOutput.permissionDecision,
    ).toBe("deny");
  }
  expect(settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.type).toBe("command");
  expect(settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toContain(
    "__command-policy-hook",
  );
  expect(args[args.indexOf("--append-system-prompt") + 1]).toContain(
    "existing",
  );
  const config = await withOpenCodePolicy(
    JSON.stringify({
      model: "custom",
      permission: {
        edit: "ask",
        bash: { "*": "ask", "git push *": "allow", "ls *": "allow" },
      },
    }),
    env,
    dir,
  );
  expect(JSON.parse(config ?? "{}")).toMatchObject({
    model: "custom",
    permission: {
      edit: "ask",
      bash: {
        "*": "ask",
        "git push": "deny",
        "git push *": "deny",
        "*/git push": "deny",
        "*/git push *": "deny",
        [`${gitBin} push`]: "deny",
        [`${gitBin} push *`]: "deny",
        gcloud: "deny",
        "gcloud *": "deny",
        "*/gcloud": "deny",
        "*/gcloud *": "deny",
        [gcloudBin]: "deny",
        [`${gcloudBin} *`]: "deny",
        "ls *": "allow",
      },
    },
  });
});

test.skipIf(process.platform === "win32")(
  "Codex merges linked user state and forbidden rules outside the original home",
  async () => {
    const source = join(dir, ".codex");
    const binDir = join(dir, "codex-bin");
    await mkdir(join(source, "rules"), { recursive: true });
    await mkdir(join(source, "sessions"));
    await mkdir(binDir, { recursive: true });
    const gcloudBin = join(binDir, "gcloud");
    const gitBin = join(binDir, "git");
    await writeFile(gcloudBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(gitBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(join(source, "config.toml"), "");
    await writeFile(join(source, "rules", "user.rules"), "");
    const env: NodeJS.ProcessEnv = { HOME: dir, PATH: binDir };
    await prepareCodexPolicyHome(env, dir);
    const home = env.CODEX_HOME ?? "";
    expect(home).toStartWith(join(dir, "codex-policy-home"));
    for (const file of ["config.toml", "sessions", "rules/user.rules"])
      expect(await realpath(join(home, file))).toBe(join(source, file));
    const rules = await readFile(
      join(home, "rules", "org-command-policy.rules"),
      "utf8",
    );
    expect(rules).toContain(
      'prefix_rule(pattern=["git","push"], decision="forbidden"',
    );
    expect(rules).toContain(
      `prefix_rule(pattern=[${JSON.stringify(gitBin)},"push"], decision="forbidden"`,
    );
    expect(rules).toContain('pattern=["gcloud"]');
    expect(rules).toContain(`pattern=[${JSON.stringify(gcloudBin)}]`);
    expect(
      await Bun.file(
        join(source, "rules", "org-command-policy.rules"),
      ).exists(),
    ).toBe(false);
  },
);
