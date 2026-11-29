import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkToolPermission } from "@/tools/manager";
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
    root = await mkdtemp(join(tmpdir(), "permission-settings-"));
    project = join(root, "project");
    previousConfigDir = process.env.LETTA_CONFIG_DIR;
    previousMode = permissionMode.getMode();
    process.env.LETTA_CONFIG_DIR = join(root, "config");
    paths = {
      user: join(root, "config", "settings.json"),
      project: join(project, ".letta", "settings.json"),
      local: join(project, ".letta", "settings.local.json"),
    };
  });

  afterEach(async () => {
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

  test.each([
    ["null", "settings must be a JSON object"],
    ['{"permissions":[]}', "permissions must be an object"],
    ['{"permissions":{"deny":"Bash"}}', "permissions.deny"],
    ['{"permissions":{"mode":false}}', "permissions.mode"],
    ['{"permissions":{"defaultMode":"unknown"}}', "permissions.defaultMode"],
  ])("reports invalid settings shape in %s", async (contents, message) => {
    await writeSettings(paths.project, contents);
    await expect(loadPermissions(project)).rejects.toThrow(
      `Failed to parse permissions in ${paths.project}: ${message}`,
    );
  });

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

  test("uses the configured mode when no mode is passed", async () => {
    await writeSettings(
      paths.project,
      '{"permissions":{"defaultMode":"strict"}}',
    );
    expect(
      await applyStartupPermissionMode({ workingDirectory: project }),
    ).toEqual({
      ok: true,
      mode: "strict",
      source: "settings",
    });
  });

  test("reports a settings read error", async () => {
    await mkdir(paths.project, { recursive: true });
    const message = `Failed to read permissions in ${paths.project}`;
    await expect(loadPermissions(project)).rejects.toThrow(message);
    await expect(
      savePermissionRule("Bash", "deny", "project", project),
    ).rejects.toThrow(message);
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

  test("loads and saves when the settings files are missing", async () => {
    expect((await loadPermissions(project)).deny).toEqual([]);
    await savePermissionRule("Bash", "deny", "project", project);
    expect((await loadPermissions(project)).deny).toEqual(["Bash"]);
  });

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
