import { expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  listenerNamespace,
  readListenerFormat,
} from "@/websocket/listener/state/listener-format";

const run = promisify(execFile);
const legacy = process.env.LETTA_TEST_LEGACY_CLI_BUNDLE;
const journal = process.env.LETTA_TEST_CLI_BUNDLE;
test.skipIf(!legacy || !journal)(
  "packed legacy and journal CLIs fence, export and recover the same namespace",
  async () => {
    if (!legacy || !journal) throw new Error("Missing packed CLIs");
    const root = await mkdtemp(join(tmpdir(), "packed-format-"));
    const backend = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ error: "offline" }, { status: 503 }),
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
    };
    async function input(
      bundle: string,
      id: string,
      fenced = false,
      enabled = bundle === journal,
    ) {
      const child = spawn(
        "node",
        [bundle, "server", "--listen", "ws://127.0.0.1:0"],
        {
          cwd: root,
          env: {
            ...env,
            LETTA_LISTENER_STATE_JOURNAL: enabled ? "1" : "0",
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
        () => done.reject(new Error(`No admission or fence evidence: ${logs}`)),
        12000,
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
            if (frame.type === "input_accepted" && frame.request_id === "probe")
              done.resolve(frame);
          };
          socket.onopen = () =>
            socket?.send(
              JSON.stringify({
                type: "input",
                request_id: "probe",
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
        }
        const frame = await done.promise;
        if (fenced) {
          expect(frame).toBeUndefined();
          if (bundle === journal && !enabled)
            expect(logs).not.toMatch(/WebSocket: ws/);
          return;
        }
        expect(frame, logs).toMatchObject({ accepted: true });
        return frame;
      } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        socket?.terminate();
        await exit;
      }
    }
    try {
      expect(await input(legacy, "before")).toBeDefined();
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
        (err) => expect(err.signal).toBe("SIGKILL"),
      );
      await input(legacy, "denied", true);
      expect(await input(journal, "after")).toBeDefined();
      expect(await readListenerFormat(ns)).toEqual({
        format: "journal",
        generation: 1,
      });
      await input(journal, "flag-off", true, false);
      await input(legacy, "denied", true);
      const output = await run(
        "node",
        [journal, "server", "--export-listener-state"],
        { env, cwd: root, timeout: 15000 },
      );
      expect(JSON.parse(output.stdout.trim())).toEqual({
        format: "legacy",
        generation: 2,
      });
      for (const id of ["before", "after"])
        expect(await input(legacy, id)).toHaveProperty("duplicate_owner_live");
    } finally {
      backend.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  90000,
);
