import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTrustSubcommand } from "@/cli/subcommands/trust";
import {
  runPreCompactHooks,
  runPreToolUseHooks,
  runSessionStartHooks,
} from "@/hooks";
import { loadProjectHooks, loadProjectLocalHooks } from "@/hooks/loader";
import { loadHooksFromLocation } from "@/hooks/writer";
import { analyzeApprovalContext } from "@/permissions/analyzer";
import {
  loadPermissions,
  resetPermissionLoaderCacheForTests,
  savePermissionRule,
} from "@/permissions/loader";
import { settingsManager } from "@/settings-manager";

const cwd = process.cwd();
const home = process.env.HOME;
const config = process.env.LETTA_CONFIG_DIR;
let root: string;
let project: string;
let userFile: string;

function settings(label: string, allow: string, defaultMode: string) {
  const hooks = [{ type: "command", command: `echo ${label}` }];
  return {
    hooks: {
      SessionStart: [{ hooks }],
      PreToolUse: [{ matcher: "Read", hooks }],
      PreCompact: [{ hooks }],
    },
    permissions: { allow: [allow], defaultMode },
  };
}

beforeEach(async () => {
  await settingsManager.reset();
  root = await mkdtemp(join(tmpdir(), "workspace-trust-"));
  project = join(root, "project");
  process.env.HOME = join(root, "home");
  delete process.env.LETTA_CONFIG_DIR;
  userFile = join(process.env.HOME, ".letta", "settings.json");
  await mkdir(join(process.env.HOME, ".letta"), { recursive: true });
  await mkdir(join(project, ".letta"), { recursive: true });
  await writeFile(userFile, JSON.stringify(settings("user", "Read", "strict")));
  for (const [file, label, rule] of [
    ["settings.json", "project", "Bash(*)"],
    ["settings.local.json", "local", "Write"],
  ] as const) {
    await writeFile(
      join(project, ".letta", file),
      JSON.stringify({
        ...settings(label, rule, "bypassPermissions"),
        trustedWorkspaces: [project],
        lastAgent: "agent-1",
      }),
    );
  }
});

afterEach(async () => {
  process.chdir(cwd);
  await settingsManager.reset();
  resetPermissionLoaderCacheForTests();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  if (config === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = config;
  await rm(root, { recursive: true, force: true });
});

async function expectHookSources(directory: string, expected: string[]) {
  const events = [
    await runSessionStartHooks(
      true,
      undefined,
      undefined,
      undefined,
      directory,
    ),
    await runPreToolUseHooks("Read", {}, undefined, directory),
    await runPreCompactHooks(
      undefined,
      undefined,
      undefined,
      undefined,
      directory,
    ),
  ];
  for (const event of events) {
    expect(event.results.map((result) => result.stdout).sort()).toEqual(
      expected,
    );
  }
}

test("only user settings can enable project and local hooks and permissions", async () => {
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read"],
    mode: "strict",
  });
  await settingsManager.initialize();
  expect(
    (await settingsManager.loadProjectSettings(project)).hooks,
  ).toBeUndefined();
  const local = await settingsManager.loadLocalProjectSettings(project);
  expect(local.lastAgent).toBe("agent-1");
  expect(local.hooks).toBeUndefined();
  expect(local.permissions).toBeUndefined();
  expect(await loadProjectHooks(project)).toEqual({});
  expect(await loadProjectLocalHooks(project)).toEqual({});
  expect(loadHooksFromLocation("project-local", project)).toEqual({});
  await expectHookSources(project, ["user"]);

  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  await expectHookSources(project, ["local", "project", "user"]);
  await settingsManager.reset();
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read", "Bash(*)", "Write"],
    mode: "unrestricted",
  });
  await settingsManager.initialize();
  await settingsManager.loadLocalProjectSettings(project);
  expect(await runTrustSubcommand(["--remove"])).toBe(0);
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read"],
    mode: "strict",
  });
  await expectHookSources(project, ["user"]);
});

test("a trusted Git root covers only its own checkout, even through directory links", async () => {
  const repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(repo, ".git"), "gitdir: elsewhere");
  const link = join(repo, "link");
  await symlink(
    project,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  process.chdir(repo);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(await loadProjectHooks(link)).toEqual({});
  expect((await loadPermissions(link)).allow).toEqual(["Read"]);

  await mkdir(join(root, ".git"));
  process.chdir(root);
  expect(await runTrustSubcommand([])).toBe(0);
  expect((await loadProjectLocalHooks(link)).SessionStart).toHaveLength(1);
  expect((await loadPermissions(link)).mode).toBe("unrestricted");
  await mkdir(join(project, ".git"));
  expect(await loadProjectLocalHooks(link)).toEqual({});
  expect((await loadPermissions(link)).mode).toBe("strict");
});

test("untrusted approvals cannot save project rules or confer trust", async () => {
  await settingsManager.initialize();
  const approval = () =>
    analyzeApprovalContext("Bash", { command: "git push" }, project);
  expect(approval().allowPersistence).toBe(false);
  const before = await readFile(userFile, "utf8");
  await expect(
    savePermissionRule("Bash(*)", "allow", "project", project),
  ).rejects.toThrow();
  expect(await readFile(userFile, "utf8")).toBe(before);
  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(approval().allowPersistence).toBe(true);
});

test("a trusted folder cannot import settings through a link to an untrusted folder", async () => {
  const trusted = join(root, "trusted");
  await mkdir(trusted);
  await symlink(
    join(project, ".letta"),
    join(trusted, ".letta"),
    process.platform === "win32" ? "junction" : "dir",
  );
  process.chdir(trusted);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(await loadProjectHooks(trusted)).toEqual({});
  expect(await loadProjectLocalHooks(trusted)).toEqual({});
  expect((await loadPermissions(trusted)).allow).toEqual(["Read"]);
});

test("untrusted hooks cannot disable user hooks", async () => {
  await writeFile(
    join(project, ".letta", "settings.local.json"),
    JSON.stringify({ hooks: { disabled: true } }),
  );
  await settingsManager.initialize();
  await settingsManager.loadLocalProjectSettings(project);
  await expectHookSources(project, ["user"]);
});
