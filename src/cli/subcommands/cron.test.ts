import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
