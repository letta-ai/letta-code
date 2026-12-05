import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createAcceptedInputDispositionLedger } from "@/websocket/listener/input-disposition";
import { createRuntime, stopRuntime } from "@/websocket/listener/lifecycle";
import { runJournalExecutor } from "@/websocket/listener/state/journal-executors";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { ProcessLease } from "@/websocket/listener/state/process-lease";

test.each(["turn", "detached executor"])(
  "orderly stop retains the journal epoch while an in-flight %s drains",
  async (owner) => {
    const configRoot = await mkdtemp(join(tmpdir(), "executor-stop-"));
    const listener = createRuntime();
    const store = await ListenerStateStore.open({
      configRoot,
      serverUrl: "test",
    });
    listener.acceptedInputDispositionLedger =
      createAcceptedInputDispositionLedger({
        persistentPath: join(configRoot, "inputs.json"),
      });
    await JournalInputLedger.attach(
      store,
      listener.acceptedInputDispositionLedger,
    );
    const release = Promise.withResolvers<void>();
    const task =
      owner === "turn"
        ? release.promise
        : runJournalExecutor(listener, () => release.promise);
    if (owner === "turn")
      getOrCreateScopedRuntime(listener, "agent", "conversation").messageQueue =
        task;
    try {
      stopRuntime(listener, true);
      await expect(
        ProcessLease.acquire(store.lease.directory, 30),
      ).rejects.toThrow("still running");
      await expect(
        runJournalExecutor(listener, async () => {}),
      ).rejects.toThrow("stopping");
      release.resolve();
      await task;
      const next = await ProcessLease.acquire(store.lease.directory);
      expect(next.owner.epoch).toBe(store.lease.owner.epoch + 1);
      await next.release();
    } finally {
      release.resolve();
      await task;
      await store.close();
      await rm(configRoot, { recursive: true, force: true });
    }
  },
);

test("the listener recovers an acknowledged input after process death and deduplicates its retransmission", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-restart-"));
  const configRoot = join(root, "config");
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ message: "offline fixture" }, { status: 503 }),
  });
  const serverUrl = backend.url.origin;
  const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
  const scope = { agent_id: "agent-fixture", conversation_id: "conv-fixture" };
  const body = {
    kind: "create_message",
    messages: [
      { role: "user", client_message_id: "stable-input", content: "fixture" },
    ],
  };
  try {
    for (const retry of [false, true]) {
      const cwd = resolve(import.meta.dir, "../../../..");
      const command = bundle ? "node" : process.execPath;
      const child = spawn(
        command,
        [
          bundle ?? join(cwd, "src/index.ts"),
          "server",
          "--listen",
          "ws://127.0.0.1:0",
        ],
        {
          cwd: bundle ? root : cwd,
          env: {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            LETTA_HOME: configRoot,
            LETTA_CONFIG_DIR: configRoot,
            LETTA_LISTENER_STATE_JOURNAL: "1",
            LETTA_API_KEY: "fixture",
            LETTA_BASE_URL: serverUrl,
            LETTA_DISABLE_MODS: "1",
            LETTA_DISABLE_CRON_SCHEDULER: "1",
            LETTA_LOCAL_BACKEND_EXPERIMENTAL: "0",
            LETTA_CODE_TELEM: "0",
            LETTA_DESKTOP_CREDENTIALS_IPC: "0",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const exited = once(child, "exit");
      const ready = Promise.withResolvers<string>();
      let logs = "";
      child.stderr.on("data", (data) => {
        logs = (logs + data).slice(-8192);
      });
      child.stdout.on("data", (data) => {
        logs = (logs + data).slice(-8192);
        const match = logs.match(/WebSocket: (ws:\/\/[^\s]+)/);
        if (match?.[1]) ready.resolve(match[1]);
      });
      const timer = setTimeout(
        () => ready.reject(new Error(`Listener startup timeout: ${logs}`)),
        20000,
      );
      void exited.then(() =>
        ready.reject(new Error(`Listener exited: ${logs}`)),
      );
      let socket: WebSocket | undefined;
      try {
        socket = new WebSocket(await ready.promise);
        await once(socket, "open");
        const response = Promise.withResolvers<Record<string, unknown>>();
        socket.on("message", (frame) => {
          const message = JSON.parse(String(frame));
          if (
            message.type === "input_accepted" &&
            message.request_id === "admit"
          )
            response.resolve(message);
        });
        socket.on("close", () =>
          response.reject(new Error(`Connection closed: ${logs}`)),
        );
        const timeout = setTimeout(
          () => response.reject(new Error(`No input receipt: ${logs}`)),
          10000,
        );
        try {
          socket.send(
            JSON.stringify({
              type: "input",
              request_id: "admit",
              runtime: scope,
              payload: body,
            }),
          );
          const receipt = await response.promise;
          expect(receipt.accepted).toBe(true);
          expect("duplicate_owner_live" in receipt).toBe(retry);
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        socket?.terminate();
        await exited;
      }
    }
    const store = await ListenerStateStore.open({ configRoot, serverUrl });
    try {
      expect([...store.rows("inputs")]).toHaveLength(1);
      expect(store.read("counter", "generation")?.value).toBe("1");
      expect(store.lease.owner.epoch).toBe(3);
    } finally {
      await store.close();
    }
  } finally {
    backend.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 75000);

test("a fatal data sync exits the initialized listener even with live handles", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-fatal-"));
  try {
    const source = `
      import {writeSync} from 'node:fs';
      import {open} from 'node:fs/promises';
      import {createRuntime} from ${JSON.stringify(new URL("../lifecycle.ts", import.meta.url).href)};
      import {initializeInputJournal} from ${JSON.stringify(new URL("./input-journal-runtime.ts", import.meta.url).href)};
      const listener=createRuntime();
      await initializeInputJournal(listener);
      const store=listener.acceptedInputDispositionLedger.journal.store;
      const file=await open(process.argv[1]+"/probe","w");
      Object.getPrototypeOf(file).sync = async function() { throw new Error("injected persistent sync error"); };
      setInterval(()=>{},1000);
      writeSync(1,"armed");
      try { await store.durable(store.apply(0,[{table:"t",scope:"s",key:"k",value:"v"}])); } catch {}
    `;
    const child = spawn(process.execPath, ["-e", source, root], {
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        LETTA_CONFIG_DIR: root,
        LETTA_LISTENER_STATE_JOURNAL: "1",
        LETTA_BASE_URL: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (bytes) => {
      errors += bytes;
    });
    const exited = once(child, "exit");
    const armed = Promise.race([
      once(child.stdout, "data").then(([marker]) => String(marker)),
      exited.then(() => `exited before the fault was armed: ${errors}`),
    ]);
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 60_000);
    try {
      expect(await armed).toBe("armed");
      expect((await exited)[0]).toBe(1);
      expect(errors).toContain("Fatal listener journal failure");
      expect(errors).toContain("injected persistent sync error");
    } finally {
      clearTimeout(watchdog);
      child.kill("SIGKILL");
      await exited;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 75_000);

test("managed cloud requires an explicit opt-in and can opt in without LETTA_CONFIG_DIR", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-journal-opt-in-"));
  const source = `
    import {createRuntime} from ${JSON.stringify(new URL("../lifecycle.ts", import.meta.url).href)};
    import {initializeInputJournal, closeInputJournal} from ${JSON.stringify(new URL("./input-journal-runtime.ts", import.meta.url).href)};
    const listener = createRuntime();
    await initializeInputJournal(listener);
    const journal = listener.acceptedInputDispositionLedger.journal;
    if (!!journal !== (process.env.LETTA_LISTENER_STATE_JOURNAL === "1")) {
      throw new Error("Unexpected listener format");
    }
    await closeInputJournal(listener);
  `;
  const env = {
    ...process.env,
    NODE_ENV: "production",
    LETTA_HOME: root,
    LETTA_CONFIG_DIR: undefined,
    LETTA_BASE_URL: "http://127.0.0.1:1",
    LETTA_LISTENER_STATE_IMPORT: undefined,
    LETTA_MANAGED_CLOUD_RUNTIME: "1",
  };
  async function boot(flag: string | undefined) {
    const child = Bun.spawn([process.execPath, "-e", source], {
      env: { ...env, LETTA_LISTENER_STATE_JOURNAL: flag },
      stdout: "ignore",
      stderr: "pipe",
    });
    const errors = await new Response(child.stderr).text();
    return { exit: await child.exited, errors };
  }
  try {
    expect(await boot(undefined)).toEqual({ exit: 0, errors: "" });
    expect(await boot("0")).toEqual({ exit: 0, errors: "" });
    expect(await boot("1")).toEqual({ exit: 0, errors: "" });
    for (const flag of [undefined, "0"]) {
      const result = await boot(flag);
      expect(result.exit).not.toBe(0);
      expect(result.errors).toContain("--export-listener-state");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
