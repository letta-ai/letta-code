import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { trackChild } from "./child-process.js";
import { waitFor } from "./process.js";

test("stopping a benchmark tree closes pipes inherited by a running grandchild", async () => {
  const child = spawn(
    "node",
    [
      "-e",
      `
    const { spawn } = require("node:child_process");
    const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", 1, 2] });
    grandchild.once("spawn", () => console.log("ready"));
  `,
    ],
    {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const lifetime = trackChild(child);
  let output = "",
    closed = false;
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.once("close", () => {
    closed = true;
  });
  try {
    await waitFor(
      () => output.includes("ready"),
      "grandchild inheriting stdout",
      3000,
    );
    const status = await lifetime.stop("SIGKILL");
    expect(closed).toBe(true);
    if (process.platform === "win32")
      expect(status.method).toBe("taskkill.exe");
    else expect(status.signal).toBe("SIGKILL");
  } finally {
    await lifetime.stop("SIGKILL");
  }
}, 10_000);

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 123,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref() {},
    kill(signal) {
      this.emit("exit", null, signal);
    },
  });
}

test("Windows teardown forces the tree before parent exit and bounds the inherited-pipe wait", async () => {
  const child = fakeChild();
  const lifetime = trackChild(child, {
    platform: "win32",
    closeMs: 30,
    launch(name, args, options) {
      expect(name).toBe("taskkill.exe");
      expect(args).toEqual(["/PID", "123", "/T", "/F"]);
      expect(options.timeout).toBe(30);
      const command = new EventEmitter();
      queueMicrotask(() => {
        child.emit("exit", 1, null);
        command.emit("close", 0);
      });
      return command;
    },
  });
  expect(await lifetime.stop("SIGKILL")).toEqual({
    code: 1,
    signal: null,
    method: "taskkill.exe",
  });
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
});

test("a hung taskkill is killed and a fallback parent kill cannot report tree success", async () => {
  const child = fakeChild();
  const signals = [];
  const lifetime = trackChild(child, {
    platform: "win32",
    closeMs: 20,
    launch: () =>
      Object.assign(new EventEmitter(), {
        kill(signal) {
          signals.push(signal);
        },
        unref() {},
      }),
  });
  child.once("exit", (_, signal) => signals.push(signal));
  await expect(lifetime.stop()).rejects.toThrow(
    "Timed out running taskkill.exe",
  );
  expect(signals).toEqual(["SIGKILL", "SIGKILL"]);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
});
