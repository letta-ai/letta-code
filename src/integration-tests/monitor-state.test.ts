import { expect, test } from "bun:test";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import type { MonitorState } from "@/backend/api/monitors";
import { apiRequest } from "@/backend/api/request";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import { monitor, shutdownMonitors } from "@/tools/impl/monitor";
import { withMonitorState } from "@/tools/impl/monitor-state";
import {
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import { task_stop } from "@/tools/impl/task-stop";
import {
  clearPendingMessages,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";

test.each(["current", "legacy"])(
  "monitors persist their lifecycle through the %s monitor API",
  async (version) => {
    const agentId = `agent-${crypto.randomUUID()}`;
    const conversationId = `conv-${crypto.randomUUID()}`;
    const records = new Map<string, MonitorState>();
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/v1/monitors" && request.method === "POST") {
          const body = (await request.json()) as Omit<
            MonitorState,
            "monitor_id"
          >;
          if (
            version === "legacy" &&
            (body.args !== undefined || body.expires_at !== undefined)
          ) {
            return Response.json(
              { detail: "Invalid request" },
              { status: 400 },
            );
          }
          const monitor_id = crypto.randomUUID();
          const record = { ...body, monitor_id };
          records.set(monitor_id, record);
          return Response.json(record);
        }
        const id = pathname.slice("/v1/monitors/".length);
        const record = pathname.startsWith("/v1/monitors/")
          ? records.get(id)
          : undefined;
        if (!record) return new Response(null, { status: 404 });
        if (request.method === "GET") return Response.json(record);
        if (request.method === "PATCH") {
          const patch = (await request.json()) as Pick<
            MonitorState,
            "status" | "output_file" | "exit_code"
          >;
          if (
            version === "legacy" &&
            ["paused", "stopped", "expired"].includes(patch.status)
          ) {
            return Response.json(
              { detail: "Invalid request" },
              { status: 400 },
            );
          }
          Object.assign(record, patch);
          return Response.json(record);
        }
        return new Response(null, { status: 405 });
      },
    });
    const restoreEnv = isolateAmbientLettaTestEnv({
      LETTA_BASE_URL: api.url.origin,
      LETTA_API_KEY: "monitor-test",
    });
    const previousMode = resolveBackendMode();
    setConfiguredBackendMode("api");
    clearPendingMessages();
    setMessageQueueAdder(() => {});
    const ids: string[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const scope = { agentId, conversationId };
    const read = (id: string) =>
      apiRequest<MonitorState>("GET", `/v1/monitors/${id}`);
    async function terminal(id: string) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const record = await read(id);
        if (record.status !== "running") return record;
        await Bun.sleep(50);
      }
      throw new Error("Monitor did not persist its terminal state");
    }
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      await settingsManager.initialize();
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing WS address");
      await runWithRuntimeContext(
        { ...scope, suppressActingUserFallback: true },
        async () => {
          for (const exitCode of [0, 7]) {
            const result = await monitor({
              description: "Command lifecycle",
              parentScope: scope,
              command: `exit ${exitCode}`,
            });
            ids.push(result.taskId);
            expect(await terminal(result.taskId)).toMatchObject({
              monitor_id: result.taskId,
              agent_id: agentId,
              conversation_id: conversationId,
              status: exitCode === 0 ? "completed" : "failed",
              exit_code: exitCode,
              kind: "command",
              output_file: backgroundProcesses.get(result.taskId)?.outputFile,
            });
          }
          const secret = `monitor-secret-${crypto.randomUUID()}`;
          const running = await monitor({
            description: "Stop lifecycle",
            parentScope: scope,
            persistent: true,
            command: `"${process.execPath}" -e "setInterval(() => {}, 1000)" # ${secret}`,
            secretEnv: { MONITOR_SENTINEL: secret },
          });
          ids.push(running.taskId);
          const saved = await read(running.taskId);
          const expandedLifecycle = version === "current";
          expect(saved.args !== undefined).toBe(expandedLifecycle);
          expect(saved.command).not.toContain(secret);
          expect(await task_stop({ task_id: running.taskId })).toMatchObject({
            killed: true,
          });
          expect((await read(running.taskId)).status).toBe(
            expandedLifecycle ? "stopped" : "failed",
          );

          const connected = once(server, "connection", {
            signal: AbortSignal.timeout(5_000),
          });
          const [socket, [peer]] = await Promise.all([
            monitor({
              description: "Socket lifecycle",
              parentScope: scope,
              ws: { url: `ws://127.0.0.1:${address.port}` },
            }),
            connected,
          ]);
          ids.push(socket.taskId);
          peer.close(1000);
          expect(await terminal(socket.taskId)).toMatchObject({
            kind: "websocket",
            status: "completed",
          });

          const script = await monitor({
            description: "Script lifecycle",
            parentScope: scope,
            script: 'emit("ready"); return 42;',
          });
          ids.push(script.taskId);
          expect(await terminal(script.taskId)).toMatchObject({
            kind: "script",
            status: "completed",
          });

          await expect(
            withMonitorState(
              {
                description: "Startup failure",
                command: "not started",
                kind: "command",
                persistent: false,
                parentScope: scope,
              },
              (id) => {
                ids.push(id);
                throw new Error("Source could not start");
              },
            ),
          ).rejects.toThrow("Source could not start");
          const failedId = ids.at(-1);
          if (!failedId) throw new Error("Missing failed monitor ID");
          expect((await read(failedId)).status).toBe("failed");

          const shutdown = await monitor({
            description: "Shutdown lifecycle",
            parentScope: scope,
            persistent: true,
            ws: { url: `ws://127.0.0.1:${address.port}` },
          });
          ids.push(shutdown.taskId);
          await shutdownMonitors();
          expect((await read(shutdown.taskId)).status).toBe(
            expandedLifecycle
              ? isManagedCloudRuntime()
                ? "paused"
                : "stopped"
              : "failed",
          );
          backgroundProcesses.delete(shutdown.taskId);
          expect((await read(shutdown.taskId)).monitor_id).toBe(
            shutdown.taskId,
          );
        },
      );
    } finally {
      for (const id of ids) {
        backgroundProcesses.get(id)?.process.kill("SIGKILL");
        clearBackgroundProcessCleanup(id);
        backgroundProcesses.delete(id);
      }
      for (const peer of server.clients) peer.terminate();
      server.close();
      await api.stop(true);
      setMessageQueueAdder(null);
      clearPendingMessages();
      setConfiguredBackendMode(previousMode);
      restoreEnv();
    }
  },
  120_000,
);
