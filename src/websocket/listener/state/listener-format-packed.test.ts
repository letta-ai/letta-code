import { expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { readCommittedTurnGroup } from "@/test-utils/listener-journal-proof";
import {
  listenerNamespace,
  pathInfo,
  readListenerFormat,
} from "@/websocket/listener/state/listener-format";

async function waitForPresend(journal: string, id: string) {
  const until = performance.now() + 45000;
  const file = await open(join(journal, "segment-0"), "r");
  try {
    let at = 0;
    while (performance.now() < until) {
      const frame = await readCommittedTurnGroup(file, at);
      if (frame) {
        if (
          frame.ops
            .flat()
            .some(
              (row) =>
                row.table === "turns" &&
                typeof row.value === "string" &&
                JSON.parse(row.value).pendingSend?.identities?.some(
                  (entry: { id: string }) => entry.id === id,
                ),
            )
        )
          return;
        at = frame.end;
      } else await Bun.sleep(20);
    }
    throw new Error("Accepted input never reached its pre-send checkpoint");
  } finally {
    await file.close();
  }
}
const run = promisify(execFile);
const legacy = process.env.LETTA_TEST_LEGACY_CLI_BUNDLE;
const journal = process.env.LETTA_TEST_CLI_BUNDLE;
test.skipIf(!legacy || !journal)(
  "packed legacy and journal CLIs fence, export and recover the same namespace",
  async () => {
    if (!legacy || !journal) throw new Error("Missing packed CLIs");
    const root = await mkdtemp(join(tmpdir(), "packed-format-"));
    let recovering = false;
    const submitted: string[] = [];
    const requests: string[] = [];
    const setup = Promise.withResolvers<void>();
    const backend = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname.replace(/\/$/, "");
        requests.push(`${request.method} ${path}`);
        if (path === "/v1/agents/agent-test") {
          if (!recovering) await setup.promise;
          return Response.json({
            id: "agent-test",
            name: "Test",
            agent_type: "letta_v1_agent",
            memory: { blocks: [] },
            tools: [],
            message_ids: [],
            tags: ["origin:letta-code"],
            metadata: {},
            model: "anthropic/claude-sonnet-4-6",
            llm_config: {
              model: "claude-sonnet-4-6",
              model_endpoint_type: "anthropic",
              context_window: 16000,
            },
            system: "Test",
          });
        }
        const conversation =
          /^\/v1\/conversations\/(conv-(?:before|after))(\/messages)?$/.exec(
            path,
          );
        if (conversation && !conversation[2])
          return Response.json({
            id: conversation[1],
            agent_id: "agent-test",
            in_context_message_ids: [],
          });
        if (conversation?.[1] && request.method === "POST") {
          const body = (await request.json()) as {
            messages: { content?: unknown }[];
          };
          const id = conversation[1].slice(5);
          if (!recovering || !JSON.stringify(body.messages).includes(id))
            return Response.json({ error: "Unexpected send" }, { status: 400 });
          submitted.push(id);
          const chunks = [
            { message_type: "assistant_message", content: "finished" },
            { message_type: "stop_reason", stop_reason: "end_turn" },
          ];
          return new Response(
            chunks
              .map(
                (chunk, i) =>
                  `data: ${JSON.stringify({ id: `message-${id}-${i}`, date: new Date().toISOString(), run_id: `run-${id}`, seq_id: i + 1, ...chunk })}\n\n`,
              )
              .join("") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (path.endsWith("/repositories"))
          return Response.json({ repositories: [] });
        return Response.json([]);
      },
    });
    const serverUrl = backend.url.origin,
      ns = listenerNamespace(root, serverUrl);
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      LETTA_CONFIG_DIR: root,
      LETTA_HOME: root,
      LETTA_BASE_URL: serverUrl,
      LETTA_API_KEY: "fixture",
      LETTA_DISABLE_CRON_SCHEDULER: "1",
      LETTA_DISABLE_MODS: "1",
      LETTA_DESKTOP_CREDENTIALS_IPC: "0",
      NODE_ENV: "production",
      LETTA_MANAGED_CLOUD_RUNTIME: "1",
    };
    async function input(
      bundle: string,
      id: string,
      fenced = false,
      flag: "1" | "0" | "unset" = bundle === journal ? "1" : "0",
      complete = false,
    ) {
      const finished = new Set<string>();
      const child = spawn(
        "node",
        [bundle, "server", "--listen", "ws://127.0.0.1:0"],
        {
          cwd: root,
          env: {
            ...env,
            LETTA_LISTENER_STATE_JOURNAL: flag === "unset" ? undefined : flag,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exit = once(child, "exit");
      const done = Promise.withResolvers<Record<string, unknown> | undefined>();
      const url = Promise.withResolvers<string>();
      let logs = "",
        socket: WebSocket | undefined;
      function diagnostic(data: Buffer) {
        logs = (logs + data.toString()).slice(-12000);
        const match = /WebSocket: (ws:\/\/\S+)/.exec(logs);
        if (match?.[1]) url.resolve(match[1]);
        if (
          fenced &&
          /ENOTDIR|not a directory|Invalid accepted-input disposition store|requires the listener journal/i.test(
            logs,
          )
        )
          done.resolve(undefined);
      }
      child.stdout.on("data", diagnostic);
      child.stderr.on("data", diagnostic);
      const timer = setTimeout(
        () =>
          done.reject(
            new Error(
              `Timed out during ${id}: ${logs}; HTTP ${requests.slice(-30).join(", ")}`,
            ),
          ),
        60000,
      );
      void exit.then(() => done.reject(new Error(`Listener exited: ${logs}`)));
      try {
        const address = await Promise.race([
          url.promise,
          done.promise.then(() => undefined),
        ]);
        if (address) {
          socket = new WebSocket(address);
          socket.onmessage = (e) => {
            const frame = JSON.parse(String(e.data));
            if (complete)
              logs = (logs + "\n" + JSON.stringify(frame).slice(0, 650)).slice(
                -9000,
              );
            if (complete && frame.type === "sync_response")
              socket?.send(
                JSON.stringify({
                  type: "resume_queue",
                  request_id: "pump",
                  runtime: frame.runtime,
                }),
              );
            if (
              complete &&
              frame.type === "turn_finished" &&
              frame.stop_reason === "end_turn"
            ) {
              finished.add(frame.run_id);
              if (finished.has("run-before") && finished.has("run-after"))
                done.resolve(frame);
            }
            if (
              !complete &&
              frame.type === "input_accepted" &&
              frame.request_id === "probe"
            )
              done.resolve(frame);
          };
          socket.onopen = () => {
            if (complete) {
              for (const name of ["before", "after"])
                socket?.send(
                  JSON.stringify({
                    type: "sync",
                    request_id: `sync-${name}`,
                    runtime: {
                      agent_id: "agent-test",
                      conversation_id: `conv-${name}`,
                    },
                  }),
                );
              return;
            }
            socket?.send(
              JSON.stringify({
                type: "input",
                request_id: "probe",
                terminal_consumer_id: "test-device",
                runtime: {
                  agent_id: "agent-test",
                  conversation_id: `conv-${id}`,
                },
                payload: {
                  kind: "create_message",
                  messages: [
                    { role: "user", client_message_id: id, content: id },
                  ],
                },
              }),
            );
          };
        }
        const frame = await done.promise;
        if (fenced) {
          expect(frame).toBeUndefined();
          if (bundle === journal && flag !== "1")
            expect(logs).not.toMatch(/WebSocket: ws/);
          return;
        }
        if (complete)
          expect([...finished].sort()).toEqual(["run-after", "run-before"]);
        else expect(frame, logs).toMatchObject({ accepted: true });
        if (bundle === journal && id === "after")
          await waitForPresend(ns.journal, id);
        return frame;
      } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        socket?.terminate();
        await exit;
      }
    }
    try {
      expect(await input(journal, "before", false, "unset")).toBeDefined();
      expect(await pathInfo(ns.selector)).toBeUndefined();
      expect(await pathInfo(ns.journal)).toBeUndefined();
      expect(JSON.parse(await readFile(ns.ledger, "utf8")).version).not.toBe(
        99,
      );
      expect(await input(legacy, "before")).toMatchObject({ accepted: true });
      expect((await readListenerFormat(ns)).format).toBe("legacy");
      await run(
        process.execPath,
        [
          "scripts/integration/listener-format-crash-fixture.ts",
          root,
          serverUrl,
          "import",
          "snapshot",
        ],
        { env },
      ).then(
        () => {
          throw new Error("Missing import cut");
        },
        (err) => {
          expect(err.stdout.trim().split(/\r?\n/)).toContain(
            "listener cut snapshot",
          );
          expect(
            (typeof err.code === "number" && err.code !== 0) || !!err.signal,
          ).toBe(true);
        },
      );
      await input(legacy, "denied", true);
      expect(await input(journal, "after")).toBeDefined();
      expect(await readListenerFormat(ns)).toEqual({
        format: "journal",
        generation: 1,
      });
      await input(journal, "flag-off", true, "0");
      await input(journal, "flag-unset", true, "unset");
      await input(legacy, "denied", true);
      const output = await run(
        "node",
        [journal, "server", "--export-listener-state"],
        { env, cwd: root, timeout: 60000 },
      );
      expect(JSON.parse(output.stdout.trim())).toEqual({
        format: "legacy",
        generation: 2,
      });
      recovering = true;
      setup.resolve();
      await input(legacy, "restore", false, "0", true);
      expect(submitted.sort()).toEqual(["after", "before"]);
    } finally {
      setup.resolve();
      backend.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  240000,
);
