import { afterEach, expect, test } from "bun:test";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import {
  type ChannelGatewayLifecycleEvent,
  startChannelGatewaySupervisor,
} from "./gateway-supervisor";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createControllableGatewayProcess(): {
  child: ChildProcess;
  stdout: PassThrough;
  exit: (code?: number, signal?: NodeJS.Signals | null) => void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter() as ChildProcess;
  let exited = false;
  const exit = (code = 0, signal: NodeJS.Signals | null = null): void => {
    if (exited) return;
    exited = true;
    Object.assign(child, { exitCode: code });
    child.emit("exit", code, signal);
  };
  Object.assign(child, {
    pid: 1234,
    stdin,
    stdout,
    stderr,
    exitCode: null,
    kill: (signal?: NodeJS.Signals | number) => {
      exit(0, typeof signal === "string" ? signal : null);
      return true;
    },
  });
  return { child, stdout, exit };
}

test("supervisor stops a crash loop after the restart budget is exhausted", async () => {
  let spawnCount = 0;
  const spawnProcess = (() => {
    spawnCount += 1;
    const process = createControllableGatewayProcess();
    queueMicrotask(() => {
      process.stdout.write("CHANNEL_GATEWAY_READY\n");
      setTimeout(() => process.exit(7), 0);
    });
    return process.child;
  }) as typeof spawn;
  let reportExhausted: ((error: Error) => void) | undefined;
  const exhausted = new Promise<Error>((resolve) => {
    reportExhausted = resolve;
  });
  let unexpectedExitCount = 0;
  const logs: string[] = [];
  const lifecycleEvents: ChannelGatewayLifecycleEvent[] = [];
  const supervisor = await startChannelGatewaySupervisor({
    appServerUrl: "ws://127.0.0.1:1/ws",
    channelNames: ["telegram"],
    launcher: { command: "fixture" },
    spawnProcess,
    restartPolicy: {
      maxAttempts: 2,
      initialDelayMs: 2,
      maxDelayMs: 3,
      stableAfterMs: 1000,
    },
    onLog: (message) => logs.push(message),
    onLifecycleEvent: (event) => lifecycleEvents.push(event),
    onUnexpectedExit: () => {
      unexpectedExitCount += 1;
    },
    onRestartExhausted: (error) => reportExhausted?.(error),
  });

  await expect(exhausted).resolves.toMatchObject({
    message: expect.stringContaining("restart attempts exhausted (2)"),
  });
  expect(spawnCount).toBe(3);
  expect(unexpectedExitCount).toBe(3);
  expect(logs).toContain("[ChannelGateway] restart attempt 1/2 in 2ms");
  expect(logs).toContain("[ChannelGateway] restart attempt 2/2 in 3ms");
  expect(lifecycleEvents.map((event) => event.kind)).toEqual([
    "exit",
    "restart_scheduled",
    "restart_ready",
    "exit",
    "restart_scheduled",
    "restart_ready",
    "exit",
    "restart_exhausted",
  ]);
  expect(lifecycleEvents[0]).toMatchObject({
    restartAttempt: 0,
    maxRestartAttempts: 2,
    exitCode: 7,
    reachedReady: true,
  });
  await supervisor.close();
});

test("an in-flight command fails once before the replacement becomes available", async () => {
  let spawnCount = 0;
  let reportReplacementReady: (() => void) | undefined;
  const replacementReady = new Promise<void>((resolve) => {
    reportReplacementReady = resolve;
  });
  const spawnProcess = (() => {
    spawnCount += 1;
    const process = createControllableGatewayProcess();
    const thisSpawn = spawnCount;
    queueMicrotask(() => {
      process.stdout.write("CHANNEL_GATEWAY_READY\n");
      if (thisSpawn === 1) {
        process.child.stdin?.once("data", () => process.exit(7));
      } else {
        reportReplacementReady?.();
      }
    });
    return process.child;
  }) as typeof spawn;
  const supervisor = await startChannelGatewaySupervisor({
    appServerUrl: "ws://127.0.0.1:1/ws",
    channelNames: ["telegram"],
    launcher: { command: "fixture" },
    spawnProcess,
    restartPolicy: { initialDelayMs: 1, maxDelayMs: 1 },
  });

  let settlementCount = 0;
  const request = supervisor
    .request({
      kind: "slash_command",
      command: "channels",
      args: "status",
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
    })
    .then(
      () => {
        settlementCount += 1;
        throw new Error("Expected command to fail when its child exited");
      },
      (error: unknown) => {
        settlementCount += 1;
        throw error;
      },
    );
  await expect(request).rejects.toMatchObject({
    message: expect.stringContaining("exited unexpectedly (7)"),
  });
  await replacementReady;
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(settlementCount).toBe(1);
  await supervisor.close();
});

test("a replacement that ignores SIGTERM is force-killed and consumes the next retry", async () => {
  let spawnCount = 0;
  let reportThirdReady: (() => void) | undefined;
  const thirdReady = new Promise<void>((resolve) => {
    reportThirdReady = resolve;
  });
  const spawnProcess = (() => {
    spawnCount += 1;
    const process = createControllableGatewayProcess();
    const thisSpawn = spawnCount;
    if (thisSpawn === 2) {
      Object.assign(process.child, {
        kill: (signal?: NodeJS.Signals | number) => {
          if (signal !== "SIGKILL") return true;
          process.exit(1, "SIGKILL");
          return true;
        },
      });
    }
    queueMicrotask(() => {
      if (thisSpawn === 2) return;
      process.stdout.write("CHANNEL_GATEWAY_READY\n");
      if (thisSpawn === 1) setTimeout(() => process.exit(7), 0);
      if (thisSpawn === 3) reportThirdReady?.();
    });
    return process.child;
  }) as typeof spawn;
  const supervisor = await startChannelGatewaySupervisor({
    appServerUrl: "ws://127.0.0.1:1/ws",
    channelNames: ["telegram"],
    launcher: { command: "fixture" },
    spawnProcess,
    restartPolicy: {
      maxAttempts: 2,
      initialDelayMs: 1,
      maxDelayMs: 1,
      readyTimeoutMs: 5,
      shutdownTimeoutMs: 5,
      stableAfterMs: 1000,
    },
  });

  await thirdReady;
  expect(spawnCount).toBe(3);
  await supervisor.close();
});

test("closing during restart backoff cancels the replacement", async () => {
  let spawnCount = 0;
  let reportUnexpectedExit: (() => void) | undefined;
  const unexpectedExit = new Promise<void>((resolve) => {
    reportUnexpectedExit = resolve;
  });
  const spawnProcess = (() => {
    spawnCount += 1;
    const process = createControllableGatewayProcess();
    queueMicrotask(() => {
      process.stdout.write("CHANNEL_GATEWAY_READY\n");
      setTimeout(() => process.exit(7), 0);
    });
    return process.child;
  }) as typeof spawn;
  const supervisor = await startChannelGatewaySupervisor({
    appServerUrl: "ws://127.0.0.1:1/ws",
    channelNames: ["telegram"],
    launcher: { command: "fixture" },
    spawnProcess,
    restartPolicy: { initialDelayMs: 50, maxDelayMs: 50 },
    onUnexpectedExit: () => reportUnexpectedExit?.(),
  });

  await unexpectedExit;
  await supervisor.close();
  await new Promise((resolve) => setTimeout(resolve, 75));
  expect(spawnCount).toBe(1);
});
