import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const runtime = { agent_id: "agent-fixture", conversation_id: "conv-fixture" };
const directRuntime = { ...runtime, conversation_id: "conv-direct" };
const group = {
  hash: "lookup-v1",
  tools: [
    {
      name: "lookup_record",
      description: "Look up a record",
      parameters: { type: "object", properties: {} },
      auto_background: false,
    },
  ],
};
const approval = {
  message_type: "approval_request_message",
  id: "message-call",
  run_id: "run-first",
  tool_call: {
    name: "lookup_record",
    tool_call_id: "call-first",
    arguments: "{}",
  },
};

test.each([
  "dispatching",
  "completed",
  "approval",
  "inline approval",
  "mixed owners",
  "legacy approval",
  "legacy mixed owners",
])(
  "explicit sync after SIGKILL during %s releases the next input",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "sync-restart-"));
    const cwd = join(root, "work");
    await mkdir(cwd);
    const interrupted = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const isApproval = scenario.endsWith("approval");
    const mixed = scenario.endsWith("mixed owners");
    const legacy = scenario.startsWith("legacy");
    const inline = scenario === "inline approval";
    const inputs: string[] = [];
    const calls: string[] = [];
    const continuations: string[] = [];
    const claims: string[] = [];
    const lookups: string[] = [];
    const terminals = new Set<string>();
    let pending = false;
    let restarted = false;
    let explicit = false;
    let resumed = false;
    let runReads = 0;
    let directReads = 0;
    let control: Bun.ServerWebSocket<string> | undefined;
    function send(command: object) {
      control?.send(JSON.stringify(command));
    }
    function submit(id: string, recovery_owner?: "listener" | "sync") {
      send({
        type: "input",
        request_id: id,
        runtime: id.startsWith("direct") ? directRuntime : runtime,
        recovery_owner,
        terminal_consumer_id: id,
        payload: {
          kind: "create_message",
          external_tools: isApproval && id === "first" ? group : undefined,
          messages: [{ role: "user", content: id, client_message_id: id }],
        },
      });
    }
    const server = Bun.serve<string>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server) {
        const url = new URL(request.url);
        const path = url.pathname;
        if (server.upgrade(request, { data: url.search })) return;
        const json = Response.json;
        if (path.endsWith("/register"))
          return json({
            connectionId: "conn-test",
            wsUrl: `ws://127.0.0.1:${server.port}/relay`,
            supportsSplitStatusChannels: true,
            supportsPairedListenerGenerations: true,
          });
        if (path.includes("/recovery-claim")) {
          const claim = (await request.json()) as {
            conversation_id: string;
            action: string;
          };
          if (!mixed || claim.conversation_id !== directRuntime.conversation_id)
            finished.reject(new Error("Unexpected HTTP claim"));
          claims.push(claim.action);
          return json({
            token: "fixture",
            fence: 1,
            expires_at: Date.now() + 15000,
            released: true,
          });
        }
        if (path.endsWith("/runtime-status")) {
          const conversation = url.searchParams.get("conversation_ids");
          if (
            restarted &&
            !explicit &&
            conversation !== directRuntime.conversation_id
          )
            finished.reject(new Error("Autonomous recovery"));
          return json({
            agent_id: runtime.agent_id,
            statuses: [
              {
                conversation_id: conversation,
                state: "IDLE",
                active_harness: null,
                active_run_ids: [],
              },
            ],
          });
        }
        if (path.endsWith(runtime.agent_id))
          return json({
            id: runtime.agent_id,
            name: "Test",
            tags: [],
            memory: { blocks: [] },
            tools: [],
            llm_config: { model: "fixture" },
          });
        if (path.endsWith(directRuntime.conversation_id))
          return json({
            id: directRuntime.conversation_id,
            ...directRuntime,
            tags: [],
            in_context_message_ids: [],
          });
        if (path.endsWith(runtime.conversation_id))
          return json({
            id: runtime.conversation_id,
            ...runtime,
            tags: [],
            in_context_message_ids: pending ? [approval.id] : [],
          });
        if (path.endsWith("/repositories")) return json({ repositories: [] });
        if (path.endsWith("/balance"))
          return json({
            billing_tier: "free",
            total_balance: 0,
            organization_id: "test",
          });
        if (path.endsWith("/subagent-tools/list"))
          return json({ serverName: "test", instructions: "", tools: [] });
        if (path.endsWith("/message-call")) return json([approval]);
        if (path.endsWith("/run-direct")) {
          if (explicit)
            finished.reject(new Error("Direct input waited for sync"));
          directReads++;
          return json({
            id: "run-direct",
            status: "completed",
            stop_reason: "end_turn",
          });
        }
        if (path.endsWith("/run-first")) {
          if (!explicit) finished.reject(new Error("Premature run read"));
          runReads++;
          return json({
            id: "run-first",
            status: "completed",
            stop_reason: pending ? "requires_approval" : "end_turn",
          });
        }
        if (path.endsWith("/messages") && request.method === "GET")
          return json(pending ? [approval] : []);
        const headers = { "Content-Type": "text/event-stream" };
        const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
        if (path.endsWith("/stream")) {
          const { otid } = (await request.json()) as { otid: string };
          lookups.push(otid);
          return new Response(
            `${frame({
              run_id: "run-first",
              message_type: "stop_reason",
              stop_reason: "end_turn",
            })}data: [DONE]\n\n`,
            { headers },
          );
        }
        if (path.endsWith("/messages") && request.method === "POST") {
          const body = (await request.json()) as {
            messages: {
              otid: string;
              approvals?: { tool_call_id: string }[];
            }[];
            client_tools: { name: string }[];
          };
          const input = body.messages[0];
          if (!input) throw new Error("Missing input");
          const direct = path.includes(directRuntime.conversation_id);
          if (restarted && !explicit && !direct)
            finished.reject(new Error("Premature dispatch"));
          if (input.approvals) {
            continuations.push(...input.approvals.map((a) => a.tool_call_id));
            if (
              body.client_tools.some((t) => t.name === "lookup_record") !==
              inline
            )
              finished.reject(new Error("Unexpected continuation tools"));
          } else inputs.push(input.otid);
          if (!restarted && scenario === "dispatching") {
            interrupted.resolve();
            return new Response(new ReadableStream(), { headers });
          }
          pending = isApproval && !restarted;
          const run_id = direct
            ? `run-${input.otid}`
            : restarted
              ? "run-next"
              : "run-first";
          const chunk = frame(
            pending
              ? approval
              : {
                  message_type: "assistant_message",
                  id: "message-done",
                  content: "done",
                  run_id,
                },
          );
          if (!restarted && (scenario === "completed" || mixed))
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(chunk));
                },
              }),
              { headers },
            );
          return new Response(
            chunk +
              frame({
                run_id,
                message_type: "stop_reason",
                stop_reason: pending ? "requires_approval" : "end_turn",
              }) +
              "data: [DONE]\n\n",
            { headers },
          );
        }
        return json([]);
      },
      websocket: {
        open(socket) {
          const params = new URLSearchParams(socket.data);
          if (params.get("channel") === "control") control = socket;
          socket.send(
            JSON.stringify({
              type: "listener_ready",
              connection_generation: params.get("connectionGeneration"),
              connection_attempt: Number(params.get("connectionAttempt")),
            }),
          );
          if (params.get("channel") === "stream")
            send({ type: "app_server_info", request_id: "info" });
        },
        message(_, raw) {
          const message = JSON.parse(String(raw));
          if (message.type === "app_server_info_response") {
            if (
              message.capabilities.turn_recovery_owner !== true ||
              !!message.capabilities.sync_turn_recovery !== legacy
            )
              finished.reject(new Error("Unexpected recovery capabilities"));
            if (!restarted) submit("first", legacy ? undefined : "sync");
            else if (mixed) submit("direct-next");
            else if (isApproval)
              send({ type: "sync", request_id: "passive", runtime });
            else submit("next");
          }
          if (message.type === "input_accepted") {
            if (!message.accepted) finished.reject(new Error(message.error));
            if (message.request_id === "next" && !isApproval)
              send({ type: "sync", request_id: "passive", runtime });
          }
          if (message.type === "external_tool_call_request") {
            calls.push(message.tool_call_id);
            if (restarted) finished.reject(new Error("Duplicate tool call"));
            interrupted.resolve();
          }
          if (
            !restarted &&
            (scenario === "completed" || mixed) &&
            message.type === "stream_delta" &&
            message.delta?.message_type === "assistant_message"
          ) {
            if (mixed && message.delta.run_id === "run-first")
              submit("direct", legacy ? "listener" : undefined);
            else interrupted.resolve();
          }
          if (
            message.type === "sync_response" &&
            message.request_id === "passive"
          ) {
            if (!message.success) finished.reject(new Error(message.error));
            explicit = true;
            send({
              type: "sync",
              request_id: "resume",
              runtime,
              resume_interrupted_turn: true,
              external_tools: inline ? group : undefined,
            });
          }
          if (
            message.type === "sync_response" &&
            message.request_id === "resume"
          ) {
            if (!message.success) finished.reject(new Error(message.error));
            if (runReads !== 1)
              finished.reject(new Error("Expected one recorded run lookup"));
            resumed = true;
          }
          if (message.type === "turn_finished") {
            if (message.terminal_consumer_ids?.includes("direct")) return;
            if (message.terminal_consumer_ids?.includes("direct-next")) {
              if (directReads !== 1 || message.stop_reason !== "end_turn")
                finished.reject(new Error("Direct input failed to recover"));
              submit("next");
              return;
            }
            if (!explicit || message.stop_reason !== "end_turn")
              finished.reject(new Error("Unexpected terminal"));
            if (terminals.has(message.turn_id)) return;
            terminals.add(message.turn_id);
            if (terminals.size === 1 && isApproval) submit("next");
            if (terminals.size === 2) finished.resolve();
          }
        },
      },
    });
    const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
    const repo = resolve(import.meta.dir, "../../../..");
    const entrypoint = bundle
      ? [resolve(bundle)]
      : [`--config=${join(repo, "bunfig.toml")}`, join(repo, "src/index.ts")];
    try {
      for (const restart of [false, true]) {
        restarted = restart;
        const child = spawn(
          bundle ? "node" : process.execPath,
          [...entrypoint, "remote", "--computer-name", "local"],
          {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              PATH: process.env.PATH,
              HOME: root,
              USERPROFILE: root,
              TMPDIR: root,
              LETTA_BASE_URL: server.url.origin,
              LETTA_API_KEY: "fixture",
              LETTA_CONFIG_DIR: join(root, "config"),
              LETTA_LISTENER_STATE_JOURNAL: "1",
              LETTA_LISTENER_INSTANCE_ID: "sandbox:test",
              ...(legacy && { LETTA_LISTENER_TURN_RECOVERY: "sync" }),
              LETTA_CODE_TELEM: "0",
              LETTA_TELEMETRY_DISABLED: "1",
              DISABLE_AUTOUPDATER: "1",
              IGNORE_SELF_HOSTED_LISTENER_ERROR: "1",
            },
          },
        );
        const exited = once(child, "close");
        let logs = "";
        for (const stream of [child.stdout, child.stderr]) {
          stream.on("data", (chunk) => {
            logs = (logs + chunk).slice(-8192);
          });
        }
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => timeout.reject(new Error(`Listener timed out: ${logs}`)),
          30000,
        );
        const unexpectedExit = exited.then(([code, signal]) => {
          throw new Error(`Listener exited (${signal ?? code}): ${logs}`);
        });
        let killed = false;
        try {
          await Promise.race([
            ...(restart ? [] : [interrupted.promise]),
            finished.promise,
            timeout.promise,
            unexpectedExit,
          ]);
        } finally {
          clearTimeout(timer);
          if (child.pid && child.exitCode === null && child.signalCode === null)
            killed = child.kill("SIGKILL");
          await exited.catch(() => {});
        }
        if (!killed) await unexpectedExit;
        if (process.platform !== "win32") {
          const [, signal] = await exited;
          expect(signal).toBe("SIGKILL");
        }
      }
      expect(resumed).toBe(true);
      expect(claims).toEqual(mixed ? ["acquire", "release"] : []);
      expect(inputs).toEqual(
        mixed ? ["first", "direct", "direct-next", "next"] : ["first", "next"],
      );
      expect(lookups).toEqual(scenario === "dispatching" ? ["first"] : []);
      expect(calls).toEqual(isApproval ? ["call-first"] : []);
      expect(continuations).toEqual(calls);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  90000,
);
