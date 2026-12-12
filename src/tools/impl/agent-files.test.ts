import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as agents from "@/backend/api/agents";
import * as sandboxFiles from "@/backend/api/sandbox-files";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  caller,
  message,
  sendAgentMessageFixture,
} from "@/test-utils/send-agent-message-fixture";
import {
  agentFileContent,
  agentFilePrompt,
  agentImageContent,
  stageAgentFiles,
  validateAgentFiles,
} from "./agent-files";
import { send_agent_message } from "./send-agent-message";

describe("agent file delivery", () => {
  let dir: string;
  const allow = async () => {};
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "recipient-files-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  test("checks the lexical and resolved Read targets before opening a symlink", async () => {
    const source = join(dir, "private");
    await writeFile(source, "private");
    await symlink(source, join(dir, "link"));
    const seen: string[] = [];
    await expect(
      runWithRuntimeContext({ workingDirectory: dir }, () =>
        validateAgentFiles(["link"], async (path) => {
          seen.push(path);
          if (path === source) throw new Error("Read denied");
        }),
      ),
    ).rejects.toThrow("link: Read denied");
    expect(seen).toEqual([join(dir, "link"), source]);
  });
  test("honors the actual workspace read guard on resolved sibling paths", async () => {
    const root = join(dir, "workspace");
    await mkdir(root);
    const restricted = join(dir, "peer");
    await writeFile(restricted, "private");
    await symlink(restricted, join(root, "link"));
    await writeFile(join(root, "owned"), "owned");
    const alias = join(tmpdir(), basename(dir) + "-alias");
    await symlink(dir, alias, "junction");
    try {
      const isolationRoot =
        process.platform === "win32" ? alias.toUpperCase() : alias;
      const workingDirectory = join(isolationRoot, "workspace");
      await runWithRuntimeContext(
        {
          workingDirectory,
          workspaceSandbox: { root: workingDirectory, isolationRoot },
        },
        async () => {
          expect((await validateAgentFiles(["owned"]))[0]?.source).toBe(
            await realpath(join(root, "owned")),
          );
          await expect(validateAgentFiles(["link"])).rejects.toThrow(
            /link:.*workspace sandbox/i,
          );
        },
      );
    } finally {
      await unlink(alias);
    }
  });
  test("rejects a batch before transfer when any input is invalid", async () => {
    await expect(validateAgentFiles([], allow)).rejects.toThrow("1 to 10");
    await expect(
      validateAgentFiles(Array(11).fill("file"), allow),
    ).rejects.toThrow("1 to 10");
    await expect(validateAgentFiles([dir], allow)).rejects.toThrow(
      "regular file",
    );
    const path = join(dir, "bytes");
    await writeFile(path, "");
    await expect(
      validateAgentFiles([path, path + "-missing"], allow),
    ).rejects.toThrow("bytes-missing");
    await truncate(path, 32 * 1024 * 1024);
    expect((await validateAgentFiles([path], allow))[0]?.size).toBe(
      32 * 1024 * 1024,
    );
    await expect(validateAgentFiles([path, path], allow)).rejects.toThrow(
      "32 MiB",
    );
    await truncate(path, 32 * 1024 * 1024 + 1);
    await expect(validateAgentFiles([path], allow)).rejects.toThrow("32 MiB");
  });
  test("preserves the local path and uses the server-confirmed path for a remote binary", async () => {
    const source = join(dir, "sample.bin");
    await writeFile(source, Buffer.from([0, 255, 1]));
    const files = await validateAgentFiles([source], allow);
    expect(agentFilePrompt("inspect", files)).toContain(JSON.stringify(source));
    const saved = "/recipient/download/sample.bin";
    const result = await stageAgentFiles(
      files,
      { conversationId: "conv-1" },
      undefined,
      async (_dest, form) => {
        const item = form.get("file") as File;
        expect(item.name).toBe("sample.bin");
        expect(Array.from(new Uint8Array(await item.arrayBuffer()))).toEqual([
          0, 255, 1,
        ]);
        return {
          device_id: "device-1",
          files: [{ path: saved, name: item.name }],
        };
      },
    );
    expect(result.deviceId).toBe("device-1");
    expect(agentFilePrompt("inspect", result.files)).toBe(
      "inspect\n\nFiles:\n" + JSON.stringify(saved),
    );
    await expect(
      stageAgentFiles(
        files,
        { conversationId: "conv-1" },
        undefined,
        async () => ({ files: [] }),
      ),
    ).rejects.toThrow("incomplete");
  });
  const uploadDeps = {
    getConfig: async () => ({ baseUrl: "https://example.com", apiKey: "test" }),
    retryDelay: async () => {},
  };
  test.each([undefined, "sandbox-recipient"])(
    "preserves the destination actor and multipart files across upload retries (sandbox %s)",
    async (sandboxId) => {
      const form = new FormData();
      form.append("file", new Blob(["first"]), "one.txt");
      form.append("file", new Blob(["second"]), "two.txt");
      const destination = {
        conversationId: "conv-recipient",
        sandboxId,
        actingUserId: "user-destination",
      };
      const receipt = {
        device_id: "device-recipient",
        files: [
          { name: "one.txt", path: "/one.txt" },
          { name: "two.txt", path: "/two.txt" },
        ],
      };
      const bodies: FormData[] = [];
      const result = await runWithRuntimeContext(caller, () =>
        sandboxFiles.uploadAgentFiles(destination, form, undefined, {
          ...uploadDeps,
          fetch: async (url, init) => {
            expect(
              new Headers(init?.headers).get("X-Letta-Acting-User-Id"),
            ).toBe("user-destination");
            bodies.push(init?.body as FormData);
            const payload = await new Request(String(url), init).formData();
            const files = payload.getAll("file") as File[];
            expect(files.map((file) => file.name)).toEqual([
              "one.txt",
              "two.txt",
            ]);
            expect(await Promise.all(files.map((file) => file.text()))).toEqual(
              ["first", "second"],
            );
            if (bodies.length === 1)
              return new Response("busy", { status: 503 });
            if (bodies.length === 2) throw new TypeError("fetch failed");
            return Response.json(receipt);
          },
        }),
      );
      expect(result).toEqual(receipt);
      expect(new Set([form, ...bodies]).size).toBe(4);
    },
  );
  test.each([
    [413, 1],
    [500, 1],
    [520, 3],
  ])(
    "surfaces HTTP %i after %i upload attempt(s)",
    async (status, expected) => {
      let attempts = 0;
      await expect(
        sandboxFiles.uploadAgentFiles(
          { conversationId: "conv-1" },
          new FormData(),
          undefined,
          {
            ...uploadDeps,
            fetch: async () =>
              new Response(`attempt ${++attempts}`, { status }),
          },
        ),
      ).rejects.toMatchObject({ status, responseText: `attempt ${expected}` });
    },
  );
  test("does not retry an aborted fetch", async () => {
    const abort = new DOMException("cancelled", "AbortError");
    await expect(
      sandboxFiles.uploadAgentFiles(
        { conversationId: "conv-1" },
        new FormData(),
        undefined,
        {
          ...uploadDeps,
          fetch: async () => {
            throw abort;
          },
          retryDelay: async () => {
            throw new Error("unexpected retry");
          },
        },
      ),
    ).rejects.toBe(abort);
  });
  test("cancelling during backoff prevents another upload", async () => {
    const controller = new AbortController();
    await expect(
      sandboxFiles.uploadAgentFiles(
        { conversationId: "conv-1" },
        new FormData(),
        controller.signal,
        {
          ...uploadDeps,
          fetch: async () => new Response("busy", { status: 503 }),
          retryDelay: async () => controller.abort(),
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  test("stages an attachment and sends the recipient path when the runtime status lookup fails", async () => {
    await writeFile(join(dir, "note.txt"), "attached note");
    const saved = "/recipient/download/note.txt";
    const status = spyOn(agents, "getAgentRuntimeStatus").mockRejectedValue(
      new Error("Runtime status unavailable"),
    );
    const upload = spyOn(sandboxFiles, "uploadAgentFiles").mockResolvedValue({
      device_id: "device-recipient",
      files: [{ path: saved, name: "note.txt" }],
    });
    try {
      const f = sendAgentMessageFixture();
      const result = await runWithRuntimeContext(
        {
          ...caller,
          workingDirectory: dir,
          connectionId: "listener-sender",
          environmentDeviceId: "device-sender",
        },
        () =>
          send_agent_message(
            { ...message, agent_id: "agent-target", file_paths: ["note.txt"] },
            f,
          ),
      );
      expect(status).toHaveBeenCalledTimes(1);
      expect(upload.mock.calls[0]?.[0].actingUserId).toBe(caller.actingUserId);
      expect(result.status).toBe("success");
      expect(f.submissions).toMatchObject([
        {
          deviceId: "device-recipient",
          content: expect.arrayContaining([
            expect.objectContaining({ text: expect.stringContaining(saved) }),
          ]),
        },
      ]);
    } finally {
      status.mockRestore();
      upload.mockRestore();
    }
  });
  test("adds a native image and falls back to an explicit path when the preview does not fit", async () => {
    const path = join(dir, "pixel.png");
    await writeFile(
      path,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const files = await validateAgentFiles([path], allow);
    const content = await agentFileContent("inspect", files);
    expect(content).toContainEqual(
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({
          type: "base64",
          media_type: "image/png",
        }),
      }),
    );
    const fallback = await agentImageContent(files, 0);
    expect(fallback.images).toHaveLength(0);
    expect(fallback.fallback).toContain(JSON.stringify(path));
  });
});
