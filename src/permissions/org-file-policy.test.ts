import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildClientSkillsPayload } from "@/agent/client-skills";
import { wrapSubagentLauncher } from "@/agent/subagents/sandbox";
import { spawnManagedWorkloadProcess } from "@/agent/subagents/subagent-process";
import { planHeadlessSandboxReexec } from "@/cli/sandbox-reexec";
import { executeCommandHook } from "@/hooks/executor";
import { runWithRuntimeContext } from "@/runtime-context";
import type { SandboxAvailability } from "@/sandbox/availability";
import {
  getSeatbeltDefineValues,
  getSeatbeltProfile,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";
import { executeExternalToolRequest } from "@/tools/external-tool-execution";
import {
  read_artifact_file,
  write_artifact_file,
} from "@/tools/impl/artifact-files";
import { provisionWorktree } from "@/tools/impl/enter-worktree";
import {
  appendClaudePolicy,
  withOpenCodePolicy,
} from "@/tools/impl/external-command-policy";
import { collectForwardedSkills } from "@/tools/impl/forwarded-skills";
import { glob } from "@/tools/impl/glob";
import { grep } from "@/tools/impl/grep";
import { ls } from "@/tools/impl/ls";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";
import { loadRenderedSkillContent } from "@/tools/impl/skill";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";
import MessageChannel from "@/tools/schemas/MessageChannel.json";
import { releaseToolExecutionContext } from "@/tools/tool-context-retention";
import { TOOL_DEFINITIONS } from "@/tools/tool-definitions";
import { checkPermission } from "./checker";
import { evaluateCommandPolicyHook } from "./command-policy-hook";
import { createMemoryConfinementLauncherWithAvailability } from "./memory-confinement-launcher";
import { updateCommandPolicy } from "./org-command-policy";
import {
  FILE_POLICY_DENIAL,
  getBlockedPaths,
  getFilePolicyPath,
  isPathBlocked,
  updateFilePolicy,
} from "./org-file-policy";

let dir: string;
let repo: string;
let saved: string | undefined;
const entries = (...paths: string[]) =>
  paths.map((path) => ({ path, description: null }));

beforeEach(async () => {
  saved = process.env.LETTA_CONFIG_DIR;
  dir = await realpath(await mkdtemp(join(tmpdir(), "file-policy-")));
  process.env.LETTA_CONFIG_DIR = join(dir, "config");
  repo = join(dir, "project");
  await mkdir(join(repo, "hidden"), { recursive: true });
  await mkdir(join(repo, "sub", "secrets"), { recursive: true });
  for (const name of [
    "visible",
    "hidden/credentials",
    "sub/secrets/token",
    "key.pem",
    ".env",
    ".env.local",
    "private",
  ]) {
    await writeFile(
      join(repo, name),
      name === "visible" ? "match allowed" : "match restricted",
    );
  }
  await symlink(
    join(repo, "hidden"),
    join(repo, "alias"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await updateFilePolicy(
    entries(
      ".env",
      ".env.*",
      "*.pem",
      "**/secrets/**",
      join(repo, "hidden"),
      join(repo, "private"),
    ),
  );
});

afterEach(async () => {
  if (saved === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = saved;
  await rm(dir, { recursive: true, force: true });
});

test("enforces persisted paths, linked parents and patch destinations before unrestricted mode", async () => {
  await updateFilePolicy([...getBlockedPaths(), ...entries("  ~/.ssh  ")]);
  expect(isPathBlocked(join(homedir(), ".ssh", "key"))).toBe(true);
  const policy = getFilePolicyPath();
  const config = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = dir;
  expect(getBlockedPaths()).toEqual([]);
  process.env.LETTA_CONFIG_DIR = config;
  expect(getBlockedPaths()).toEqual(JSON.parse(await readFile(policy, "utf8")));
  const denied = [
    ["Read", { file_path: "alias/credentials" }],
    ["read_file", { path: "~/.ssh/key" }],
    ["ReadLSP", { file_path: "alias/new.ts" }],
    ["Write", { file_path: "sub/../.env" }],
    ["Write", { file_path: policy }],
    ["Edit", { file_path: "sub/.env.local" }],
    ["MultiEdit", { file_path: "key.pem" }],
    ["NotebookEdit", { notebook_path: "alias/new.ipynb" }],
    ["ViewImage", { path: "sub/secrets/photo.png" }],
    ["LS", { path: "hidden" }],
    ["ListDir", { path: "alias" }],
    ["SetWorkingDirectory", { path: "sub/secrets" }],
    ["Glob", { pattern: "**/.env" }],
    ["Grep", { path: "alias", pattern: "match" }],
    ...["Agent", "SendAgentMessage", "Handoff"].map(
      (name) => [name, { file_paths: ["visible", "private"] }] as const,
    ),
    ...["ApplyPatch", "apply_patch"].map(
      (name) =>
        [
          name,
          {
            input:
              "*** Begin Patch\n*** Update File: visible\n*** Move to: alias/new.txt\n*** End Patch",
          },
        ] as const,
    ),
    ["Bash", { command: "cat '.env'" }],
    ["Bash", { command: "bash -lc 'cat sub/secrets/key'" }],
    ["Bash", { command: "cat key.pem | head" }],
    ["exec_command", { cmd: "printf value>.env.local" }],
    ["Monitor", { command: "tail -f .env" }],
    ["write_stdin", { chars: "cat *.pem\n" }],
    ["shell", { command: ["cat", "private"] }],
  ] as const;
  for (const [tool, args] of denied)
    expect(
      checkPermission(tool, args, { allow: [tool] }, repo, {
        mode: "unrestricted",
      }).decision,
      tool,
    ).toBe("deny");
  expect(
    checkPermission(
      "Bash",
      { command: "cat .environment hidden-sibling/file" },
      {},
      repo,
      { mode: "unrestricted" },
    ).decision,
  ).toBe("allow");
});

test.skipIf(process.platform === "win32")(
  "file policy resolves a trailing-space symlink independently of its sibling",
  async () => {
    await symlink(join(repo, "private"), join(repo, "visible "));
    const read = (file_path: string) =>
      checkPermission("Read", { file_path }, {}, repo, {
        mode: "unrestricted",
      });
    expect(read("visible ")).toMatchObject({
      decision: "deny",
      matchedRule: "organization-file-policy",
    });
    expect(read("visible").decision).toBe("allow");
  },
);

test("every registered path argument is checked before unrestricted approval", () => {
  const tools = {
    ...TOOL_DEFINITIONS,
    MessageChannel: { schema: MessageChannel },
  };
  for (const [name, { schema }] of Object.entries(tools)) {
    for (const key of Object.keys(schema.properties ?? {})) {
      if (!/(paths?|workdir|media)$/i.test(key)) continue;
      const path = "alias/credentials";
      const args = { [key]: key === "file_paths" ? ["visible", path] : path };
      expect(
        checkPermission(name, args, {}, repo, { mode: "unrestricted" })
          .matchedRule,
        `${name}.${key}`,
      ).toBe("organization-file-policy");
    }
  }
});

test("external uploads recheck the final media path at execution", async () => {
  const result = await runWithRuntimeContext({ workingDirectory: repo }, () =>
    executeExternalToolRequest(
      "upload",
      "message_channel",
      { media: " alias/credentials " },
      async () => ({ content: [], isError: false }),
    ),
  );
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain(FILE_POLICY_DENIAL);
});

test("skill discovery, invocation and resource listings exclude restricted paths", async () => {
  const root = join(repo, "skills");
  const skill = join(root, "example");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: example\n---\nAllowed instructions",
  );
  await writeFile(join(skill, "public.md"), "public");
  await writeFile(join(skill, "key.pem"), "restricted");
  await mkdir(join(skill, "secrets"));
  await writeFile(join(skill, "secrets", "token"), "restricted");
  const content = await loadRenderedSkillContent("example", {
    skillsDir: root,
  });
  expect(content).toContain("public.md");
  expect(content).not.toContain("key.pem");
  expect(content).not.toContain("secrets/token");

  const forwarded = await runWithRuntimeContext(
    {
      workingDirectory: repo,
      skillsDirectory: root,
      skillSources: ["project"],
    },
    () => collectForwardedSkills(["example"], "agent-test"),
  );
  expect(forwarded?.map(({ path }) => path).sort()).toEqual([
    "example/SKILL.md",
    "example/public.md",
  ]);

  const blocked = join(repo, "hidden", "SKILL.md");
  await writeFile(
    blocked,
    "---\nname: restricted-skill\n---\nRestricted instructions",
  );
  await symlink(
    join(repo, "hidden"),
    join(root, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  if (process.platform !== "win32") {
    await mkdir(join(root, "linked-file"));
    await symlink(blocked, join(root, "linked-file", "SKILL.md"));
  }
  const discover = () =>
    buildClientSkillsPayload({
      workingDirectory: repo,
      skillsDirectory: root,
      skillSources: ["project"],
    });
  expect((await discover()).skillPathById).toEqual({
    example: join(skill, "SKILL.md"),
  });
  await updateFilePolicy([...getBlockedPaths(), ...entries(skill)]);
  expect((await discover()).skillPathById).toEqual({});
  await expect(
    loadRenderedSkillContent("restricted-skill", { skillsDir: root }),
  ).rejects.toThrow();
});

test("worktree provisioning skips blocked sources and destinations", async () => {
  const worktreePath = join(dir, "worktree");
  await mkdir(worktreePath);
  await writeFile(
    join(repo, ".worktreeinclude"),
    "visible\nprivate\nsub\nother",
  );
  await writeFile(join(repo, "other"), "restricted destination");
  await updateFilePolicy([
    ...getBlockedPaths(),
    ...entries(join(worktreePath, "other")),
  ]);
  await provisionWorktree({
    primaryRoot: repo,
    worktreePath,
    symlinkDependencies: false,
  });
  expect(await readFile(join(worktreePath, "visible"), "utf8")).toBe(
    "match allowed",
  );
  for (const path of ["private", "sub/secrets/token", "other"])
    await expect(stat(join(worktreePath, path))).rejects.toMatchObject({
      code: "ENOENT",
    });
});

test("artifact aliases enforce the policy under the artifact root", async () => {
  const enabled = process.env.LETTA_ARTIFACTS;
  const root = process.env.LETTA_ARTIFACTS_DIR;
  process.env.LETTA_ARTIFACTS = "1";
  process.env.LETTA_ARTIFACTS_DIR = repo;
  try {
    await expect(
      read_artifact_file({ path: "artifacts/alias/credentials" }),
    ).rejects.toThrow(FILE_POLICY_DENIAL);
    await expect(
      write_artifact_file({
        path: "external/artifacts/alias/new",
        content: "blocked",
      }),
    ).rejects.toThrow(FILE_POLICY_DENIAL);
    await expect(
      write_artifact_file({ path: ".letta/settings.json", content: "{}" }),
    ).rejects.toThrow(FILE_POLICY_DENIAL);
    expect((await read_artifact_file({ path: "visible" })).content).toBe(
      "match allowed",
    );
  } finally {
    if (enabled === undefined) delete process.env.LETTA_ARTIFACTS;
    else process.env.LETTA_ARTIFACTS = enabled;
    if (root === undefined) delete process.env.LETTA_ARTIFACTS_DIR;
    else process.env.LETTA_ARTIFACTS_DIR = root;
  }
});

test("Windows drive rules cover mixed separators, case and extended paths", async () => {
  await updateFilePolicy(
    entries("C:\\Users\\Alice\\Repo\\.letta\\settings.json", "D:/Private/Keys"),
  );
  for (const path of [
    "c:/users/ALICE/repo/.letta/SETTINGS.json",
    "\\\\?\\C:\\Users\\Alice\\Repo\\.letta\\settings.json",
    "d:\\private\\keys\\cert",
  ])
    expect(isPathBlocked(path), path).toBe(true);
  for (const path of [
    "C:/Users/Alice/Repo/.letta/settings.local.json",
    "C:/Private/Keys/cert",
    "D:/Private/Keys-old/cert",
  ])
    expect(isPathBlocked(path), path).toBe(false);
  expect(
    checkPermission(
      "Read",
      { file_path: ".letta\\settings.json" },
      {},
      "c:/USERS/alice/repo",
      { mode: "unrestricted" },
    ).decision,
  ).toBe("deny");
});

test.skipIf(process.platform === "win32")(
  "UNC policy matching works off-host without connecting to a network share",
  async () => {
    await updateFilePolicy(
      entries("\\\\Server\\Share\\Credentials", "//server/archive/*.pem"),
    );
    for (const path of [
      "//SERVER/share/credentials/token",
      "\\\\?\\UNC\\SERVER\\Share\\Credentials\\token",
      "\\\\SERVER\\archive\\key.PEM",
    ])
      expect(isPathBlocked(path), path).toBe(true);
    expect(isPathBlocked("//server/other/credentials/token")).toBe(false);
  },
);

test("a policy pushed after approval prevents execution", async () => {
  const { contextId } = await prepareToolExecutionContextForSpecificTools(
    ["Read"],
    { workingDirectory: repo, permissionModeState: { mode: "unrestricted" } },
  );
  try {
    const args = { file_path: join(repo, "visible") };
    expect(
      checkPermission("Read", args, {}, repo, { mode: "unrestricted" })
        .decision,
    ).toBe("allow");
    await updateFilePolicy(entries("visible"));
    const result = await executeTool("Read", args, {
      toolContextId: contextId,
    });
    expect(result.status).toBe("error");
    expect(result.toolReturn).not.toContain("match allowed");
    await updateFilePolicy([]);
    expect(
      (await executeTool("Read", args, { toolContextId: contextId })).status,
    ).toBe("success");
  } finally {
    releaseToolExecutionContext(contextId);
  }
});

test("directory listings omit blocked names and symlink aliases before counting", async () => {
  await expect(ls({ path: join(repo, "alias") })).rejects.toThrow();
  const listing = (await ls({ path: repo })).content[0]?.text;
  const children = listing?.split("\n").slice(2).join("\n");
  expect(children).toContain("visible");
  for (const name of ["private", "alias", "hidden", "key.pem", ".env"])
    expect(children).not.toContain(name);
});

test.skipIf(!Bun.which("rg"))(
  "recursive search excludes blocked data before ripgrep returns content or counts",
  async () => {
    await runWithRuntimeContext({ workingDirectory: repo }, async () => {
      expect((await glob({ pattern: "**/*" })).files).toEqual([
        join(repo, "visible"),
      ]);
      for (const output_mode of [
        "content",
        "count",
        "files_with_matches",
      ] as const) {
        const result = await grep({
          pattern: "match",
          glob: "**/*",
          output_mode,
        });
        expect(result.output).toContain("visible");
        expect(result.output).not.toContain("restricted");
        expect(result.files ?? result.matches).toBe(1);
      }
      await expect(
        grep({ pattern: "match", path: "alias/credentials" }),
      ).rejects.toThrow();
    });
  },
);

test.skipIf(!Bun.which("rg"))(
  "absolute search exclusions preserve files with the same name elsewhere",
  async () => {
    const other = join(repo, "sub", "private");
    await writeFile(other, "match allowed");
    for (const workingDirectory of [repo, dir]) {
      const result = await runWithRuntimeContext({ workingDirectory }, () =>
        glob({ pattern: "**/private", path: repo }),
      );
      expect(result.files).toEqual([other]);
    }
  },
);

test("Claude and OpenCode apply file-only policy over existing permissions", async () => {
  const args: string[] = [];
  appendClaudePolicy(args);
  expect(args).toContain("Read(**/.env)");
  expect(args).toContain("Edit(**/*.pem)");
  const hook = JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}").hooks
    .PreToolUse[0];
  for (const [tool_name, tool_input] of [
    ["Read", { file_path: "alias/credentials" }],
    ["NotebookEdit", { notebook_path: "sub/secrets/private" }],
    ["Bash", { command: "cat .env" }],
    ["Write", { file_path: "key.pem" }],
  ] as const) {
    expect(hook.matcher.split("|")).toContain(tool_name);
    expect(
      evaluateCommandPolicyHook(
        JSON.stringify({ tool_name, tool_input, cwd: repo }),
      )?.hookSpecificOutput.permissionDecision,
    ).toBe("deny");
  }
  expect(
    evaluateCommandPolicyHook(
      JSON.stringify({
        tool_name: "Read",
        tool_input: { file_path: "visible" },
        cwd: repo,
      }),
    ),
  ).toBeNull();
  const config = JSON.parse(
    (await withOpenCodePolicy(
      JSON.stringify({
        permission: { read: { "*.pem": "allow", "*": "ask" }, edit: "ask" },
      }),
    )) ?? "{}",
  );
  for (const tool of ["read", "edit"]) {
    expect(config.permission[tool]).toMatchObject({
      "*": "ask",
      "*.pem": "deny",
      "*/.env": "deny",
      "*/secrets/*": "deny",
    });
  }
});

test.skipIf(process.platform === "win32")(
  "concrete file and directory masks compose with globs on both launchers",
  async () => {
    const launcher = ["/bin/sh", "-c", "cat visible"];
    const wrapped = async (backend: "seatbelt" | "bwrap") =>
      (
        await applyShellSandbox(launcher, repo, process.env, {
          availability: { backend, reason: "test" },
        })
      ).launcher;
    const linux = await wrapped("bwrap");
    const i = linux.indexOf(join(repo, "private"));
    expect(linux[i - 2]).toBe("--ro-bind");
    const blocker = await stat(linux[i - 1] ?? "");
    expect(blocker.size).toBe(0);
    expect(blocker.mode & 0o777).toBe(0);
    const folder = join(repo, "hidden");
    expect(linux[linux.indexOf(folder) - 1]).toBe("--tmpfs");
    expect(linux[linux.lastIndexOf(folder) - 1]).toBe("--remount-ro");
    expect(linux.slice(-3)).toEqual(launcher);
    const mac = await wrapped("seatbelt");
    const profile = mac[2] ?? "";
    const denies = seatbeltFileDenials(profile);
    for (const path of [
      folder,
      `${folder.toUpperCase()}/credentials`,
      join(repo, "PRIVATE"),
      join(repo, "KEY.PEM"),
    ])
      expect(
        denies.some((re) => re.test(path)),
        path,
      ).toBe(true);
    expect(denies.some((re) => re.test(`${folder}-sibling`))).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "the OS sandbox denies reading and replacing a masked file and subtree while keeping siblings accessible",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;
    const command = [
      "cat visible",
      "cat private hidden/credentials",
      ...(availability.backend === "seatbelt"
        ? ["cat .env key.pem sub/secrets/token"]
        : []),
      "echo changed > private",
      "echo changed > hidden/credentials",
    ].join("; ");
    const { launcher, env } = await applyShellSandbox(
      ["/bin/sh", "-c", command],
      repo,
      process.env,
      { availability },
    );
    const result = spawnSync(launcher[0] ?? "", launcher.slice(1), {
      cwd: repo,
      env,
      encoding: "utf8",
    });
    expect(result.stdout, result.stderr).toBe("match allowed");
    expect(result.status).not.toBe(0);
    const worker = await spawnManagedWorkloadProcess(
      "/bin/sh",
      ["-c", "cat visible; cat private hidden/credentials"],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          LETTA_CONFIG_DIR: process.env.LETTA_CONFIG_DIR,
        },
      },
    );
    let stdout = "";
    worker.process.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    await worker.completion;
    expect(stdout).toBe("match allowed");
    for (const path of ["private", "hidden/credentials"])
      expect(await readFile(join(repo, path), "utf8")).toBe("match restricted");
  },
);

async function runPolicyShell(commands: string[]) {
  const availability = await requireOsSandboxBackend();
  if (!availability) return false;
  const { launcher, env } = await applyShellSandbox(
    ["/bin/sh", "-c", commands.join("; ")],
    repo,
    process.env,
    { availability },
  );
  const result = spawnSync(launcher[0] ?? "", launcher.slice(1), {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  return true;
}

test.skipIf(process.platform === "win32")(
  "nested masks prevent renaming ancestors and creating blocked paths while siblings remain writable",
  async () => {
    await updateFilePolicy(
      entries(
        join(repo, "alias/credentials"),
        join(repo, "sub/secrets/token"),
        join(repo, "sub/missing"),
        join(repo, "future/nested/secret"),
      ),
    );
    if (
      !(await runPolicyShell([
        "mv ../config ../relocated && exit 10",
        "mv sub/secrets moved && exit 1",
        "mv sub moved && exit 2",
        "mv hidden moved && exit 3",
        "echo changed > sub/missing && exit 4",
        "mkdir -p future/nested || exit 5",
        "echo changed > future/nested/secret && exit 6",
        "mkdir future/nested/secret && exit 7",
        "mv future moved && exit 8",
        "cat alias/credentials sub/secrets/token",
        "echo allowed > future/nested/sibling || exit 9",
        "echo ok > sub/secrets/notes && mv sub/secrets/notes sub/secrets/sibling",
      ]))
    )
      return;
    expect(await readFile(join(repo, "future/nested/sibling"), "utf8")).toBe(
      "allowed\n",
    );
    expect(await readFile(join(repo, "sub/secrets/sibling"), "utf8")).toBe(
      "ok\n",
    );
  },
);

test.skipIf(process.platform !== "linux")(
  "bwrap starts with dangling symlinks at blocked leaves and ancestors while masking other missing files",
  async () => {
    await symlink("absent/file", join(repo, "leaf"));
    await symlink("absent/dir", join(repo, "parent"));
    await updateFilePolicy(
      entries(
        join(repo, "leaf"),
        join(repo, "parent/secret"),
        join(repo, "missing"),
      ),
    );
    await runPolicyShell([
      "test -L leaf && test -L parent && test ! -e absent || exit 1",
      "echo changed > missing && exit 2",
      "echo ok > sibling",
    ]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "Seatbelt folds case for concrete paths, future directories and resolved glob prefixes",
  async () => {
    await updateFilePolicy(
      entries(
        join(repo, "SUB/Secrets"),
        join(repo, "alias/cred*"),
        join(repo, "Future/Private"),
      ),
    );
    if (
      !(await runPolicyShell([
        "cat sub/secrets/token alias/credentials hidden/credentials",
        "mv sub moved && exit 1",
        "mv hidden moved && exit 2",
        "mkdir future || exit 3",
        "mkdir future/PRIVATE && exit 4",
        "echo changed > future/private && exit 5",
        "mv future moved && exit 6",
        "echo ok > future/private-sibling && mv future/private-sibling future/notes",
      ]))
    )
      return;
    expect(await readFile(join(repo, "future/notes"), "utf8")).toBe("ok\n");
  },
);

test.skipIf(process.platform === "win32")(
  "command hooks respect file masks and command shims until rules are cleared",
  async () => {
    if (!(await requireOsSandboxBackend())) return;
    const run = (command: string) =>
      executeCommandHook(
        { type: "command", command, quiet: true },
        {
          event_type: "SessionStart",
          working_directory: repo,
          is_new_session: false,
        },
        repo,
      );
    await updateFilePolicy(entries(join(repo, "private")));
    const result = await run('cat private; printf "%s" "$LETTA_HOOK_EVENT"');
    expect(result.stdout).toBe("SessionStart");
    await updateFilePolicy([]);
    await updateCommandPolicy([{ command: "cat private", description: null }]);
    expect((await run("cat private")).stderr).toContain(
      "Blocked by organization command policy",
    );
    await updateCommandPolicy([]);
    expect((await run("cat private")).stdout).toBe("match restricted");
  },
);

test("native writes and edits protect settings and mods only while organization rules are active", async () => {
  const config = join(dir, "config");
  const global = join(config, "settings.json");
  const project = join(repo, ".letta");
  await mkdir(project);
  await mkdir(join(config, "mods"));
  await symlink(
    join(config, "mods"),
    join(repo, "mod-link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await writeFile(global, "{}");
  const { contextId } = await prepareToolExecutionContextForSpecificTools(
    ["Write", "Edit"],
    { workingDirectory: repo, permissionModeState: { mode: "unrestricted" } },
  );
  const options = { toolContextId: contextId };
  const write = {
    file_path: join(project, "settings.local.json"),
    content: "{}",
  };
  const edit = {
    file_path: global,
    old_string: "{}",
    new_string: '{"hooks":{}}',
  };
  try {
    for (const policy of ["file", "command"]) {
      if (policy === "command") {
        await updateFilePolicy([]);
        await updateCommandPolicy([{ command: "git push", description: null }]);
      }
      for (const file_path of [
        global,
        ".letta/settings.json",
        ".letta/settings.local.json",
        "nested/.letta/settings.extra.json",
        "mod-link/new.ts",
        ".letta/mods/demo.ts",
        join(config, "mods", "demo.ts"),
      ]) {
        expect(
          checkPermission("Write", { file_path }, {}, repo, {
            mode: "unrestricted",
          }).decision,
          file_path,
        ).toBe("deny");
        expect(
          checkPermission("Read", { file_path }, {}, repo, {
            mode: "unrestricted",
          }).decision,
          file_path,
        ).toBe("allow");
      }
      expect(
        checkPermission(
          "ApplyPatch",
          {
            input:
              "*** Begin Patch\n*** Update File: visible\n*** Move to: .letta/settings.json\n*** End Patch",
          },
          {},
          repo,
          { mode: "unrestricted" },
        ).decision,
      ).toBe("deny");
      expect((await executeTool("Write", write, options)).status).toBe("error");
      expect((await executeTool("Edit", edit, options)).status).toBe("error");
      expect(await readFile(global, "utf8")).toBe("{}");
      await expect(stat(write.file_path)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await updateCommandPolicy([]);
    expect((await executeTool("Write", write, options)).status).toBe("success");
    expect((await executeTool("Edit", edit, options)).status).toBe("success");
    expect(await readFile(global, "utf8")).toBe(edit.new_string);
    expect(await readFile(write.file_path, "utf8")).toBe("{}");
  } finally {
    releaseToolExecutionContext(contextId);
  }
});

test.skipIf(process.platform === "win32")(
  "the sandbox preserves readable settings and prevents creating hook and mod configuration",
  async () => {
    const global = join(dir, "config", "settings.json");
    await writeFile(global, "{}");
    await mkdir(join(repo, ".letta"));
    await writeFile(join(repo, ".letta", "settings.json"), "{}");
    if (
      !(await runPolicyShell([
        'test "$(cat ../config/settings.json)" = "{}" || exit 1',
        "echo changed > ../config/settings.json && exit 2",
        "mkdir -p ../config/mods && echo changed > ../config/mods/new.ts && exit 3",
        "echo changed > .letta/settings.json && exit 4",
        "echo changed > .letta/settings.local.json && exit 5",
        "mkdir -p .letta/mods && echo changed > .letta/mods/new.ts && exit 6",
        "mv .letta relocated && exit 7",
        "echo ok > settings.json",
      ]))
    )
      return;
    expect(await readFile(global, "utf8")).toBe("{}");
    expect(await readFile(join(repo, "settings.json"), "utf8")).toBe("ok\n");
    await updateFilePolicy([]);
    await updateCommandPolicy([{ command: "git push", description: null }]);
    await rm(join(repo, ".letta"), { recursive: true });
    await runPolicyShell([
      "mkdir -p .letta && echo changed > .letta/settings.json && exit 1",
      "echo changed > ../config/settings.json && exit 2",
      "echo ok > visible",
    ]);
    await updateCommandPolicy([]);
    await mkdir(join(repo, ".letta"), { recursive: true });
    await runPolicyShell(["echo '{}' > .letta/settings.local.json"]);
    expect(
      await readFile(join(repo, ".letta/settings.local.json"), "utf8"),
    ).toBe("{}\n");
  },
);

test.skipIf(process.platform !== "linux")(
  "command hooks do not run without an enforceable file sandbox",
  async () => {
    await updateFilePolicy(entries("*.pem"));
    const result = await executeCommandHook(
      { type: "command", command: "cat key.pem", quiet: true },
      {
        event_type: "SessionStart",
        working_directory: repo,
        is_new_session: false,
      },
      repo,
    );
    expect(result.error).toContain(FILE_POLICY_DENIAL);
    expect(result.stdout).toBe("");
  },
);

function seatbeltFileDenials(profile: string) {
  return [
    ...profile.matchAll(
      /deny file-read\* file-write\* file-link file-clone \(regex #"([^"]+)"/g,
    ),
  ].map(([, source]) => new RegExp(source ?? ""));
}

async function outerLaunchers(availability: SandboxAvailability) {
  const command = "/bin/sh";
  const args = [
    "-c",
    [
      'cd "$MEMORY_DIR" || exit 1',
      "cat visible || exit 2",
      "cat private hidden/credentials sub/secrets/token",
      "mv sub moved && exit 3",
      "echo changed > sub/missing && exit 4",
      'echo changed >> "$LETTA_CONFIG_DIR/policy/file-policy.json" && exit 5',
      'echo changed >> "$LETTA_CONFIG_DIR/settings.json" && exit 6',
      'mkdir -p "$LETTA_CONFIG_DIR/hooks" && echo changed > "$LETTA_CONFIG_DIR/hooks/run" && exit 7',
      "mkdir -p .letta/mods && echo changed > .letta/mods/test.ts && exit 8",
      "mkdir -p .letta && echo changed > .letta/settings.json && exit 9",
      'echo ok > sub/sibling && printf " writable"',
      "exit 0",
    ].join("; "),
  ];
  const env = {
    HOME: dir,
    PATH: process.env.PATH,
    LETTA_CONFIG_DIR: join(dir, "config"),
    MEMORY_DIR: repo,
    USER_CWD: repo,
    LETTA_CODE_BIN: command,
    LETTA_CODE_BIN_ARGS_JSON: JSON.stringify(args),
  };
  const launchers: Record<string, string[]> = {};
  for (const sandbox of ["read-only", "memory-write", "cross-agent"] as const) {
    const wrapped = await wrapSubagentLauncher({
      launcher: { command, args },
      cwd: repo,
      sandbox,
      backendMode: "api",
      memoryRoots: [repo],
      inheritedPrimaryRoot: repo,
      env,
      availability,
    });
    if (!wrapped) throw new Error("Expected a sandboxed subagent");
    launchers[sandbox] = [wrapped.command, ...wrapped.args];
  }
  const plan = await planHeadlessSandboxReexec(
    ["-p", "hi", "--agent", "agent-self", "--sandbox", "cross-agent"],
    { env, cwd: repo, detectBackend: async () => availability },
  );
  if (plan.kind !== "reexec") throw new Error("Expected sandbox re-exec");
  launchers.reexec = [plan.command, ...plan.args];
  launchers.memory = createMemoryConfinementLauncherWithAvailability(
    {
      launcher: [command, ...args],
      env,
      scratchDir: join(dir, "scratch"),
    },
    availability,
  ).launcher;
  return { launchers, env };
}

test.skipIf(process.platform === "win32")(
  "outer Seatbelt profiles deny blocked paths and globs after memory grants and protect policy artifacts",
  async () => {
    const { launchers, env } = await outerLaunchers({
      backend: "seatbelt",
      reason: "test",
    });
    for (const [name, launcher] of Object.entries(launchers)) {
      const profile = getSeatbeltProfile(launcher);
      const denies = seatbeltFileDenials(
        profile.slice(profile.lastIndexOf("(allow file-read*")),
      );
      for (const path of ["private", "hidden/credentials", "key.pem"]) {
        expect(
          denies.some((rule) => rule.test(join(repo, path))),
          name,
        ).toBe(true);
      }
      const writes = [
        ...profile.matchAll(/deny file-write\* \(regex #"([^"]+)"/g),
      ].map(([, source]) => new RegExp(source ?? ""));
      for (const path of [
        "settings.local.json",
        "hooks/run",
        "mods/test.ts",
        "extensions/test.ts",
      ]) {
        expect(
          writes.some((rule) => rule.test(join(repo, ".letta", path))),
          name,
        ).toBe(true);
      }
      expect(getSeatbeltDefineValues(launcher, "READONLY_"), name).toContain(
        join(dir, "config", "policy"),
      );
      expect(getSeatbeltDefineValues(launcher, "NO_UNLINK_"), name).toContain(
        env.LETTA_CONFIG_DIR,
      );
    }

    await updateFilePolicy([]);
    process.env.LETTA_CONFIG_DIR = dir;
    const cleared = await outerLaunchers({
      backend: "seatbelt",
      reason: "test",
    });
    for (const launcher of Object.values(cleared.launchers)) {
      expect(getSeatbeltDefineValues(launcher, "READONLY_")).not.toContain(
        join(env.LETTA_CONFIG_DIR, "policy"),
      );
    }
  },
);

test.skipIf(process.platform === "win32")(
  "outer OS sandboxes mask canaries inside allowed memory and block ancestor renames and late creation",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;
    await updateFilePolicy(
      entries(
        join(repo, "private"),
        join(repo, "hidden"),
        join(repo, "sub/missing"),
      ),
    );
    process.env.LETTA_CONFIG_DIR = join(dir, "parent-config");
    await updateFilePolicy(entries(join(repo, "sub/secrets/token")));
    const { launchers, env } = await outerLaunchers(availability);
    for (const [name, launcher] of Object.entries(launchers)) {
      const result = spawnSync(launcher[0] ?? "", launcher.slice(1), {
        env,
        cwd: repo,
        encoding: "utf8",
      });
      expect(result.status, name + result.stderr).toBe(0);
      expect(result.stdout, name + result.stderr).toBe(
        name === "read-only" ? "match allowed" : "match allowed writable",
      );
    }
  },
);
