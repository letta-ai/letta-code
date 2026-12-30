import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  FILE_POLICY_DENIAL,
  updateFilePolicy,
} from "@/permissions/org-file-policy";
import { removeTestDir } from "@/test-utils/test-fs";
import { createFileCommandSession } from "./file-commands";

function createHarness() {
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const session = createFileCommandSession({
    socket: {} as WebSocket,
    safeSocketSend: (_socket, payload) => {
      sent.push(payload);
      return true;
    },
    runDetachedListenerTask: (_commandName, task) => {
      tasks.push(task());
    },
  });
  return {
    sent,
    async send(command: Record<string, unknown>) {
      const handled = session.handle({ type: "write_file", ...command });
      await Promise.all(tasks.splice(0));
      return handled;
    },
  };
}

describe("listener write_file", () => {
  const tempDirs: string[] = [];
  const originalHome = process.env.HOME;
  const originalConfig = process.env.LETTA_CONFIG_DIR;

  afterEach(async () => {
    process.env.HOME = originalHome;
    if (originalConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfig;
    for (const dir of tempDirs.splice(0)) {
      await removeTestDir(dir);
    }
  });

  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "letta-write-file-"));
    tempDirs.push(root);
    return root;
  }

  test("denies text writes, binary writes and moves before modifying either path", async () => {
    const root = await tempRoot();
    process.env.LETTA_CONFIG_DIR = join(root, "config");
    process.env.HOME = root;
    const blocked = join(root, "blocked");
    const partial = join(root, "partial");
    await writeFile(blocked, "original");
    await writeFile(partial, "chunk");
    await updateFilePolicy([{ path: blocked, description: null }]);
    const harness = createHarness();
    const binary = {
      encoding: "base64",
      content: Buffer.from("more").toString("base64"),
    };
    for (const command of [
      { path: blocked, content: "replacement" },
      { path: "$HOME/blocked", content: "replacement" },
      { path: blocked, ...binary },
      { path: join(root, "config", "settings.json"), content: "{}" },
      {
        path: partial,
        ...binary,
        append: true,
        move_to: "~/config/mods/demo.ts",
      },
      { path: partial, ...binary, append: true, move_to: "~/blocked" },
    ]) {
      await harness.send({ ...command, request_id: "blocked" });
      expect(harness.sent.pop()).toMatchObject({
        type: "write_file_response",
        success: false,
        error: FILE_POLICY_DENIAL,
      });
      expect(await readFile(blocked, "utf8")).toBe("original");
      expect(await readFile(partial, "utf8")).toBe("chunk");
    }
  });

  test("move_to publishes a chunked temporary file at its final path", async () => {
    const root = await tempRoot();
    const partial = join(root, "x.bin.partial-1");
    const target = join(root, "final", "x.bin");
    const harness = createHarness();

    await harness.send({
      path: partial,
      content: Buffer.from([1, 2]).toString("base64"),
      encoding: "base64",
      request_id: "m1",
    });
    await harness.send({
      path: partial,
      content: Buffer.from([3]).toString("base64"),
      encoding: "base64",
      append: true,
      move_to: target,
      request_id: "m2",
    });
    expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3]));
    await expect(readFile(partial)).rejects.toThrow();
    expect(harness.sent[1]).toEqual({
      type: "write_file_response",
      request_id: "m2",
      path: target,
      bytes_written: 1,
      success: true,
    });
  });

  test("rejects invalid base64, relative paths, and utf8 append", async () => {
    const root = await tempRoot();
    const harness = createHarness();

    await harness.send({
      path: join(root, "bad.bin"),
      content: "not base64!",
      encoding: "base64",
      request_id: "e1",
    });
    await harness.send({
      path: "relative.bin",
      content: "",
      encoding: "base64",
      request_id: "e2",
    });
    await harness.send({
      path: join(root, "text.txt"),
      content: "x",
      append: true,
      request_id: "e3",
    });
    expect(harness.sent).toEqual([
      expect.objectContaining({ request_id: "e1", success: false }),
      expect.objectContaining({ request_id: "e2", success: false }),
      expect.objectContaining({
        request_id: "e3",
        success: false,
        error: "write_file append/move_to require base64",
      }),
    ]);
  });

  test("rejects unknown encodings at the protocol boundary", async () => {
    const harness = createHarness();
    expect(
      await harness.send({
        path: "/tmp/x",
        content: "",
        encoding: "hex",
        request_id: "p1",
      }),
    ).toBe(false);
    expect(
      await harness.send({
        path: "/tmp/x",
        content: "",
        append: "yes",
        request_id: "p2",
      }),
    ).toBe(false);
    expect(harness.sent).toHaveLength(0);
  });
});
