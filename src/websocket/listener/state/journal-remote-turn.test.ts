import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ApprovalToolResult } from "@/agent/approval-execution";
import { deriveListenerInstanceId } from "@/websocket/listen-register";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import { setListenerStateScope } from "@/websocket/listener/state/listener-state-scope";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";

const agent = "agent-test";
const conversation = "conv-test";
const runtime = { agent_id: agent, conversation_id: conversation };
const scope = getConversationRuntimeKey(agent, conversation);
const marker = "journal tool result fixture";
const baseUrl = "https://api.letta.com";

for (const boundary of ["tool", "terminal"] as const) {
  test(`remote recovers the ${boundary} observed by its peer after process death`, async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-journal-"));
    const project = join(root, "project");
    const configRoot = join(root, "config");
    await mkdir(project);
    const example = join(project, "example.txt");
    await writeFile(example, marker);
    const preload = join(root, "loopback.mjs");
    const syncLog = join(root, "main-thread-sync");
    await writeFile(
      preload,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { isMainThread } from "node:worker_threads";
      for (const name of ["fsyncSync", "fdatasyncSync"]) {
        const sync = fs[name];
        fs[name] = function(fd) {
          if (isMainThread && fs.existsSync(process.env.TEST_SYNC_LOG))
            fs.appendFileSync(process.env.TEST_SYNC_LOG, name + "\\n");
          return sync(fd);
        };
      }
      syncBuiltinESMExports();
      const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const local = new URL(url.pathname + url.search, process.env.TEST_LISTENER_HTTP);
        return original(new Request(local, request), { signal: request.signal });
      };
    `,
    );
    const observed = Promise.withResolvers<void>();
    type SentMessage = { otid: string; approvals?: ApprovalToolResult[] };
    const requests: SentMessage[][] = [];
    let terminal:
      | {
          stop_reason: string;
          idempotency_key: string;
          terminal_consumer_ids?: string[];
        }
      | undefined;
    const host = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      websocket: {
        open(ws) {
          writeFileSync(syncLog, "");
          ws.send(
            JSON.stringify({
              type: "input",
              request_id: "admit",
              terminal_consumer_id: "consumer",
              runtime,
              payload: {
                kind: "create_message",
                messages: [
                  {
                    role: "user",
                    content: "Read the test file",
                    client_message_id: "cm-test",
                    otid: "cm-test",
                  },
                ],
              },
            }),
          );
        },
        message(ws, raw) {
          const frame = JSON.parse(String(raw));
          if (frame.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
          if (frame.type === "turn_finished") {
            terminal = frame;
            if (boundary === "terminal") observed.resolve();
          }
        },
      },
      async fetch(request, server) {
        if (server.upgrade(request)) return;
        const path = new URL(request.url).pathname;
        if (path.endsWith("/environments/register"))
          return Response.json({
            connectionId: "conn-fixture",
            wsUrl: `ws://127.0.0.1:${server.port}/control`,
          });
        if (
          request.method === "POST" &&
          path === `/v1/conversations/${conversation}/messages`
        ) {
          const body = (await request.json()) as { messages: SentMessage[] };
          requests.push(body.messages);
          if (requests.length === 2 && boundary === "tool") {
            observed.resolve();
            return new Response(new ReadableStream(), {
              headers: { "content-type": "text/event-stream" },
            });
          }
          const first = requests.length === 1;
          const chunks = [
            first
              ? {
                  message_type: "approval_request_message",
                  tool_call: {
                    tool_call_id: "call-read",
                    name: "Read",
                    arguments: JSON.stringify({ file_path: example }),
                  },
                }
              : { message_type: "assistant_message", content: "done" },
            {
              message_type: "stop_reason",
              stop_reason: first ? "requires_approval" : "end_turn",
            },
          ];
          return new Response(
            chunks
              .map(
                (chunk, i) =>
                  `data: ${JSON.stringify({ id: `message-${i}`, date: new Date().toISOString(), run_id: "run-fixture", seq_id: i + 1, ...chunk })}\n\n`,
              )
              .join("") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (path === `/v1/agents/${agent}`)
          return Response.json({
            id: agent,
            name: "Fixture",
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
        if (path === `/v1/conversations/${conversation}`)
          return Response.json({
            id: conversation,
            agent_id: agent,
            in_context_message_ids: [],
          });
        if (path.endsWith("/repositories"))
          return Response.json({ repositories: [] });
        return Response.json([]);
      },
    });
    const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
    const child = spawn(
      bundle ? "node" : process.execPath,
      [
        bundle ? "--import" : "--preload",
        preload,
        bundle ?? resolve(import.meta.dir, "../../../index.ts"),
        "remote",
        "--env-name",
        "journal-test",
      ],
      {
        cwd: project,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          HOME: root,
          USERPROFILE: root,
          LETTA_CONFIG_DIR: configRoot,
          LETTA_HOME: configRoot,
          LETTA_API_KEY: "fixture",
          LETTA_BASE_URL: baseUrl,
          TEST_LISTENER_HTTP: host.url.origin,
          TEST_SYNC_LOG: syncLog,
          LETTA_LISTENER_STATE_JOURNAL: "1",
          LETTA_DISABLE_MODS: "1",
          LETTA_DISABLE_CRON_SCHEDULER: "1",
          LETTA_LOCAL_BACKEND_EXPERIMENTAL: "0",
          LETTA_CODE_TELEM: "0",
          LETTA_DESKTOP_CREDENTIALS_IPC: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let logs = "";
    for (const pipe of [child.stdout, child.stderr])
      pipe.on("data", (b) => {
        logs = (logs + b).slice(-4096);
      });
    const exit = once(child, "exit");
    void exit.then(() =>
      observed.reject(new Error(`Listener exited: ${logs}`)),
    );
    const timeout = setTimeout(
      () => observed.reject(new Error(`No ${boundary} observed: ${logs}`)),
      30_000,
    );
    try {
      await observed.promise;
      child.kill("SIGKILL");
      await exit;
      expect(await readFile(syncLog, "utf8")).toBe("");
      expect(requests).toHaveLength(2);
      const exact = requests[1]?.[0]?.approvals?.[0];
      expect(exact?.status).toBe("success");
      expect(exact?.tool_return).toContain(marker);
      setListenerStateScope(deriveListenerInstanceId("server", "journal-test"));
      const store = await ListenerStateStore.open({
        configRoot,
        serverUrl: baseUrl,
      }).finally(() => setListenerStateScope(null));
      try {
        expect(store.lease.owner.epoch).toBe(2);
        const turn = journalTurns(store);
        await turn.materialize(scope);
        const header = turn.turns.reader(agent, conversation).main();
        if (boundary === "tool") {
          expect(header?.firstSendOtids).toEqual(
            requests[0]?.map((m) => m.otid),
          );
          expect(header?.runId).toBe("run-fixture");
          expect(header?.durableInputIdentities).toEqual([
            { domain: "input", id: "cm-test" },
          ]);
          expect(header?.results[0]).toEqual(exact);
          expect(header?.requestOtid).toBe(requests[1]?.[0]?.otid);
        } else {
          const saved = turn.terminals.reader(agent, conversation).get()
            ?.terminals[0];
          expect(terminal?.stop_reason).toBe("end_turn");
          expect(saved?.id).toBe(terminal?.idempotency_key);
          expect(saved?.requiredConsumerIds).toEqual(["consumer"]);
          expect(saved?.claim?.connectionId).toBe("conn-fixture");
        }
      } finally {
        await store.close();
      }
    } finally {
      clearTimeout(timeout);
      child.kill("SIGKILL");
      await exit;
      host.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);
}
