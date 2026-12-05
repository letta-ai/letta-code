import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test.each([
  {
    name: "uses the inherited device ID in a fresh process",
    runtimeDeviceId: "listener-device",
    organizationId: "org-test",
    expectedTarget: "listener-device",
  },
  {
    name: "uses the saved device ID in a plain shell",
    organizationId: "org-test",
    expectedTarget: "saved-device",
  },
  {
    name: "honors --computer on a registered computer",
    organizationId: "org-test",
    computer: "other-device",
    expectedTarget: "other-device",
  },
  { name: "rejects a saved device ID that returns 404" },
  { name: "rejects a local-only device", organizationId: "local" },
  { name: "rejects a missing device ID without creating one", noSavedId: true },
])("cron add $name", async (scenario) => {
  const configDir = mkdtempSync(join(tmpdir(), "letta-cron-add-test-"));
  const settingsPath = join(configDir, "settings.json");
  const savedDeviceId = scenario.noSavedId ? undefined : "saved-device";
  const deviceId = scenario.runtimeDeviceId ?? savedDeviceId;
  const environmentLookups: string[] = [];
  const createdSchedules: unknown[] = [];
  const schedulePath = "/v1/agents/agent-test/schedule";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === schedulePath) {
        if (request.method === "POST") {
          createdSchedules.push(await request.json());
          return Response.json({ id: "schedule-test" });
        }
        return Response.json({ scheduled_messages: [], has_next_page: false });
      }
      if (path === "/v1/environments") {
        return Response.json({
          connections: [
            { deviceId: "other-device", organizationId: "org-test" },
          ],
          hasNextPage: false,
        });
      }
      if (path.startsWith("/v1/environments/")) {
        environmentLookups.push(path);
        if (
          deviceId &&
          path === `/v1/environments/${deviceId}` &&
          scenario.organizationId
        ) {
          return Response.json({
            deviceId,
            organizationId: scenario.organizationId,
          });
        }
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    writeFileSync(settingsPath, JSON.stringify({ deviceId: savedDeviceId }));
    const cli = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "src/index.ts",
        "cron",
        "add",
        "--agent",
        "agent-test",
        "--name",
        "build-check",
        "--description",
        "Check the build",
        "--prompt",
        "Check the build.",
        "--every",
        "1h",
        ...(scenario.computer ? ["--computer", scenario.computer] : []),
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        env: {
          PATH: process.env.PATH,
          ...(process.platform === "win32" && {
            SystemRoot: process.env.SystemRoot,
            ComSpec: process.env.ComSpec,
          }),
          LETTA_BASE_URL: server.url.origin,
          LETTA_CONFIG_DIR: configDir,
          LETTA_CODE_TELEM: "0",
          LETTA_RUNTIME_ENVIRONMENT_DEVICE_ID: scenario.runtimeDeviceId,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const stderr = await new Response(cli.stderr).text();
    if (scenario.expectedTarget) {
      expect(await cli.exited, stderr).toBe(0);
      expect(createdSchedules).toMatchObject([
        { target_device_id: scenario.expectedTarget },
      ]);
    } else {
      expect(await cli.exited, stderr).toBe(1);
      expect(stderr).toContain(
        "Error: Register this computer with `letta server`, then retry.",
      );
      expect(createdSchedules).toHaveLength(0);
    }
    expect(environmentLookups).toEqual(
      deviceId ? [`/v1/environments/${deviceId}`] : [],
    );
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).deviceId).toBe(
      savedDeviceId,
    );
  } finally {
    server.stop(true);
    rmSync(configDir, { recursive: true, force: true });
  }
});

test.each(["list", "get"])(
  "cron %s includes paused Cloud schedule status",
  async (action) => {
    const configDir = mkdtempSync(join(tmpdir(), "letta-cron-test-"));
    const schedule = {
      id: "schedule-test",
      agent_id: "agent-test",
      status: "paused",
      message: { messages: [{ role: "user", content: "Check the build." }] },
      schedule: { type: "recurring", cron_expression: "0 * * * *" },
      next_scheduled_time: null,
      use_sandbox: true,
    };
    const schedulePath = "/v1/agents/agent-test/schedule";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        switch (new URL(request.url).pathname) {
          case schedulePath:
            return Response.json({
              scheduled_messages: [schedule],
              has_next_page: false,
            });
          case `${schedulePath}/${schedule.id}`:
            return Response.json(schedule);
          default:
            return new Response(null, { status: 404 });
        }
      },
    });

    try {
      const cli = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { runCronSubcommand } from "./src/cli/subcommands/cron.ts";
         process.exitCode = await runCronSubcommand(process.argv.slice(1));`,
          action,
          ...(action === "get" ? [schedule.id] : []),
          "--agent",
          schedule.agent_id,
        ],
        {
          cwd: fileURLToPath(new URL("../../../", import.meta.url)),
          env: {
            PATH: process.env.PATH,
            ...(process.platform === "win32" && {
              SystemRoot: process.env.SystemRoot,
              ComSpec: process.env.ComSpec,
            }),
            LETTA_BASE_URL: server.url.origin,
            LETTA_CONFIG_DIR: configDir,
          },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      const output = await new Response(cli.stdout).text();
      expect(await cli.exited).toBe(0);
      const expected = {
        id: schedule.id,
        status: "paused",
        next_scheduled_time: null,
      };
      expect(JSON.parse(output)).toMatchObject(
        action === "list" ? [expected] : expected,
      );
    } finally {
      server.stop(true);
      rmSync(configDir, { recursive: true, force: true });
    }
  },
);
