import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { settingsManager } from "@/settings-manager";
import { checkToolPermission } from "@/tools/manager";
import { canonicalize } from "@/utils/settings-path";
import {
  loadPermissions,
  resetPermissionLoaderCacheForTests,
  savePermissionRule,
} from "./loader";
import { permissionMode } from "./mode";
import { applyStartupPermissionMode } from "./startup";

describe("permission settings", () => {
  let root: string;
  let project: string;
  let paths: Record<"user" | "project" | "local", string>;
  let previousConfigDir: string | undefined;
  let previousMode: ReturnType<typeof permissionMode.getMode>;

  beforeEach(async () => {
    await settingsManager.reset();
    root = await mkdtemp(join(tmpdir(), "permission-settings-"));
    project = join(root, "project");
    previousConfigDir = process.env.LETTA_CONFIG_DIR;
    previousMode = permissionMode.getMode();
    process.env.LETTA_CONFIG_DIR = join(root, "config");
    await mkdir(project);
    project = canonicalize(project);
    await settingsManager.initialize();
    settingsManager.updateSettings({ trustedWorkspaces: [project] });
    await settingsManager.flush();
    paths = {
      user: join(root, "config", "settings.json"),
      project: join(project, ".letta", "settings.json"),
      local: join(project, ".letta", "settings.local.json"),
    };
  });

  afterEach(async () => {
    await settingsManager.reset();
    if (previousConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previousConfigDir;
    permissionMode.setMode(previousMode);
    resetPermissionLoaderCacheForTests();
    await rm(root, { recursive: true, force: true });
  });

  async function writeSettings(path: string, contents: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }

  test.each(["user", "project", "local"] as const)(
    "reports invalid JSON in %s settings after a successful load",
    async (scope) => {
      const path = paths[scope];
      await writeSettings(path, '{"permissions":{"deny":["Bash"]}}');
      expect((await loadPermissions(project)).deny).toEqual(["Bash"]);
      await writeSettings(path, '{"permissions":');
      await expect(loadPermissions(project)).rejects.toThrow(
        `Failed to parse permissions in ${path}: invalid JSON`,
      );
    },
  );

  test("reports malformed settings at startup and preserves explicit mode precedence", async () => {
    await writeSettings(paths.user, "{");
    expect(
      await applyStartupPermissionMode({ workingDirectory: project }),
    ).toEqual({
      ok: false,
      error: `Failed to parse permissions in ${paths.user}: invalid JSON`,
    });
    expect(
      await applyStartupPermissionMode({
        permissionModeValue: "strict",
        workingDirectory: project,
      }),
    ).toEqual({ ok: true, mode: "strict", source: "cli" });
  });

  test.each(["{\n  ", "[]"])(
    "leaves existing settings bytes intact for %j",
    async (contents) => {
      await writeSettings(paths.local, contents);
      const original = await readFile(paths.local);
      await expect(
        savePermissionRule("Bash", "deny", "local", project),
      ).rejects.toThrow(`Failed to parse permissions in ${paths.local}`);
      expect(await readFile(paths.local)).toEqual(original);
    },
  );

  test("reports malformed settings during a tool check", async () => {
    await writeSettings(paths.local, "{");
    expect(
      await checkToolPermission("Bash", { command: "pwd" }, project),
    ).toMatchObject({
      decision: "deny",
      reason: `Failed to parse permissions in ${paths.local}: invalid JSON`,
    });
  });
});
