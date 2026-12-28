import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestDir } from "@/test-utils/test-fs";
import {
  awaitNativeSessionCaptureDrainForTests,
  clearNativeSessionCaptureForTests,
  rememberNativeSession,
  reserveNativeSessionCapture,
  captureNativeSession as sealNativeSession,
  setNativeSessionCaptureSealHookForTests,
} from "./native-session-capture";
import { persistNativeSessionOwner } from "./native-session-owner";

const ID = "11111111-1111-4111-8111-111111111111";
const scope = {
  agentId: "agent-parent",
  conversationId: "conv-parent",
  actingUserId: "user-parent",
};
let directory: string | undefined;
let server: Server | undefined;

afterEach(async () => {
  if (server)
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
  if (directory) await removeTestDir(directory);
  directory = undefined;
  await clearNativeSessionCaptureForTests();
});

async function captureNativeSession(
  ...args: Parameters<typeof sealNativeSession>
): Promise<void> {
  await sealNativeSession(...args);
  await awaitNativeSessionCaptureDrainForTests(args[0], args[1]);
}

async function fixture(source: "claude_code" | "codex", bytes: Buffer) {
  directory = await mkdtemp(join(tmpdir(), "native-session-capture-"));
  const nativeDir =
    source === "claude_code"
      ? join(directory, ".claude", "projects", "-repo")
      : join(directory, ".codex", "sessions", "2026", "09", "27");
  await mkdir(nativeDir, { recursive: true });
  const path = join(
    nativeDir,
    source === "claude_code"
      ? `${ID}.jsonl`
      : `rollout-2026-09-27T01-01-01-${ID}.jsonl`,
  );
  await writeFile(path, bytes);
  return { path, env: { HOME: directory } };
}

async function endpoint(
  calls: Array<{
    url: string;
    body: Record<string, unknown>;
    actingUser: string | undefined;
  }>,
  fail:
    | boolean
    | number
    | ((requestNumber: number) => boolean | number) = false,
  beforeResponse?: (requestNumber: number) => Promise<void>,
  responseBody?: (body: Record<string, unknown>) => Record<string, unknown>,
) {
  server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<
      string,
      unknown
    >;
    calls.push({
      url: request.url ?? "",
      body,
      actingUser: request.headers["x-letta-acting-user-id"] as
        | string
        | undefined,
    });
    await beforeResponse?.(calls.length);
    const failure = typeof fail === "function" ? fail(calls.length) : fail;
    if (failure) {
      response
        .writeHead(typeof failure === "number" ? failure : 503)
        .end('{"error":"unavailable"}');
      return;
    }
    response.writeHead(202, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify(
        responseBody?.(body) ?? {
          chunk_index: body.chunk_index,
          accepted_bytes: Buffer.from(String(body.data_base64), "base64")
            .length,
        },
      ),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test HTTP address");
  return `http://127.0.0.1:${address.port}`;
}

describe("native CLI JSONL capture", () => {
  test("a restored worker uploads only new bytes across turns after a restart", async () => {
    const prefix = Buffer.from('{"text":"café"}\n');
    const { path, env } = await fixture("codex", prefix);
    persistNativeSessionOwner("codex", ID, {
      ...scope,
      restoredByteOffset: prefix.length,
      restoredChunkIndex: 7,
    });
    const calls: Parameters<typeof endpoint>[0] = [];
    const options = {
      baseUrl: await endpoint(calls),
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    await captureNativeSession("codex", ID, scope, env, options);
    expect(calls).toHaveLength(0);
    for (const line of ["first\n", "second\n"]) {
      await appendFile(path, line);
      await captureNativeSession("codex", ID, scope, env, options);
    }
    expect(
      calls.map(({ body }) => [
        body.chunk_index,
        Buffer.from(String(body.data_base64), "base64").toString(),
      ]),
    ).toEqual([
      [7, "first\n"],
      [8, "second\n"],
    ]);
  });

  test.each([
    { restoredByteOffset: 8, restoredChunkIndex: 2 },
    { restoredByteOffset: 1 },
    { restoredChunkIndex: 2 },
  ])("ignores an unusable restore position %j", async (position) => {
    const bytes = Buffer.from("{}\n");
    const { env } = await fixture("claude_code", bytes);
    persistNativeSessionOwner("claude_code", ID, { ...scope, ...position });
    const calls: Parameters<typeof endpoint>[0] = [];
    rememberNativeSession("claude_code", ID, scope, "https://api.letta.com");
    await captureNativeSession("claude_code", ID, scope, env, {
      baseUrl: await endpoint(calls),
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    });
    expect(calls.map(({ body }) => body)).toMatchObject([
      { chunk_index: 0, data_base64: bytes.toString("base64") },
    ]);
  });

  test("shares discovery and upload when two captures start together", async () => {
    const { path, env } = await fixture("claude_code", Buffer.from("first\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls);
    rememberNativeSession("claude_code", ID, scope, "https://api.letta.com");
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    await Promise.all([
      captureNativeSession("claude_code", ID, scope, env, options),
      captureNativeSession("claude_code", ID, scope, env, options),
    ]);
    expect(calls).toHaveLength(1);
    await appendFile(path, "second\n");
    await captureNativeSession("claude_code", ID, scope, env, options);
    expect(
      calls.map(({ body }) =>
        Buffer.from(String(body.data_base64), "base64").toString(),
      ),
    ).toEqual(["first\n", "second\n"]);
  });

  test("captures an append while the prior chunk is still uploading", async () => {
    const { path, env } = await fixture("codex", Buffer.from("first\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    let firstReceived!: () => void;
    let releaseFirst!: () => void;
    const received = new Promise<void>((resolve) => {
      firstReceived = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const url = await endpoint(calls, false, async (number) => {
      if (number === 1) {
        firstReceived();
        await release;
      }
    });
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    const first = captureNativeSession("codex", ID, scope, env, options);
    await received;
    await appendFile(path, "second\n");
    const second = captureNativeSession("codex", ID, scope, env, options);
    releaseFirst();
    await Promise.all([first, second]);
    expect(
      calls.map(({ body }) =>
        Buffer.from(String(body.data_base64), "base64").toString(),
      ),
    ).toEqual(["first\n", "second\n"]);
  });

  test("an in-place rewrite during upload cannot corrupt the captured EOF", async () => {
    const native = Buffer.alloc(256 * 1024 * 2 + 17, "a");
    const { path, env } = await fixture("codex", native);
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    let firstReceived!: () => void;
    let releaseFirst!: () => void;
    const received = new Promise<void>((resolve) => {
      firstReceived = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const url = await endpoint(calls, false, async (number) => {
      if (number === 1) {
        firstReceived();
        await release;
      }
    });
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    const capture = captureNativeSession("codex", ID, scope, env, {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    });
    await received;
    await writeFile(path, Buffer.alloc(native.length, "b"));
    releaseFirst();
    await capture;
    expect(
      Buffer.concat(
        calls.map(({ body }) =>
          Buffer.from(String(body.data_base64), "base64"),
        ),
      ),
    ).toEqual(native);
  });

  test("queued uploads own an immutable copy of caller scope", async () => {
    const { env } = await fixture("codex", Buffer.from("owned\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls);
    const mutableScope = { ...scope };
    rememberNativeSession("codex", ID, mutableScope, "https://api.letta.com");
    const mutableOptions = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    const capture = captureNativeSession(
      "codex",
      ID,
      mutableScope,
      env,
      mutableOptions,
    );
    mutableScope.agentId = "agent-mutated";
    mutableScope.conversationId = "conv-mutated";
    mutableScope.actingUserId = "user-mutated";
    mutableOptions.baseUrl = "http://127.0.0.1:1";
    mutableOptions.apiKey = "mutated";
    await capture;
    expect(calls[0]?.body.agent_id).toBe(scope.agentId);
    expect(calls[0]?.url).toContain(scope.conversationId);
    expect(calls[0]?.actingUser).toBe(scope.actingUserId);
  });

  test("chunks large native records by bytes without loss", async () => {
    const native = Buffer.from(
      `${JSON.stringify({ text: "𝄞".repeat(180_000) })}\n`,
    );
    const { env } = await fixture("claude_code", native);
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls);
    rememberNativeSession("claude_code", ID, scope, "https://api.letta.com");
    await captureNativeSession("claude_code", ID, scope, env, {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    });
    expect(calls.length).toBeGreaterThan(2);
    expect(
      calls.every(
        ({ body }) =>
          Buffer.from(String(body.data_base64), "base64").length <= 256 * 1024,
      ),
    ).toBe(true);
    expect(
      Buffer.concat(
        calls.map(({ body }) =>
          Buffer.from(String(body.data_base64), "base64"),
        ),
      ),
    ).toEqual(native);
  });

  test.each([
    [undefined, "ambient-user"],
    [null, undefined],
  ] as const)(
    "native upload actor %s preserves tri-state inheritance",
    async (actingUserId, expected) => {
      const previousActor = process.env.LETTA_ACTING_USER_ID;
      process.env.LETTA_ACTING_USER_ID = "ambient-user";
      try {
        const { env } = await fixture("claude_code", Buffer.from("{}\n"));
        const calls: Array<{
          url: string;
          body: Record<string, unknown>;
          actingUser: string | undefined;
        }> = [];
        const url = await endpoint(calls);
        const actorScope = { ...scope, actingUserId };
        rememberNativeSession(
          "claude_code",
          ID,
          actorScope,
          "https://api.letta.com",
        );
        await captureNativeSession("claude_code", ID, actorScope, env, {
          baseUrl: url,
          apiKey: "test",
          cloudUrl: "https://api.letta.com",
        });
        expect(calls[0]?.actingUser).toBe(expected);
      } finally {
        if (previousActor === undefined)
          delete process.env.LETTA_ACTING_USER_ID;
        else process.env.LETTA_ACTING_USER_ID = previousActor;
      }
    },
  );

  test("seals rapid turns into non-overlapping actor-owned segments while upload is stalled", async () => {
    const { path, env } = await fixture("codex", Buffer.from("one\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const url = await endpoint(calls, false, async (number) => {
      if (number === 1) await gate;
    });
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    await sealNativeSession(
      "codex",
      ID,
      { ...scope, actingUserId: "one" },
      env,
      options,
    );
    await appendFile(path, "two\n");
    await sealNativeSession(
      "codex",
      ID,
      { ...scope, actingUserId: "two" },
      env,
      options,
    );
    await appendFile(path, "three\n");
    await sealNativeSession(
      "codex",
      ID,
      { ...scope, actingUserId: "three" },
      env,
      options,
    );
    release();
    await awaitNativeSessionCaptureDrainForTests("codex", ID);
    expect(
      calls.map((call) => ({
        actor: call.actingUser,
        data: Buffer.from(String(call.body.data_base64), "base64").toString(),
      })),
    ).toEqual([
      { actor: "one", data: "one\n" },
      { actor: "two", data: "two\n" },
      { actor: "three", data: "three\n" },
    ]);
  });

  test("blocks the next actor until async discovery seals the prior boundary", async () => {
    const { path, env } = await fixture("codex", Buffer.from("actor-a\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls);
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    let entered!: () => void;
    const discovered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setNativeSessionCaptureSealHookForTests(async () => {
      entered();
      await gate;
    });
    const actorA = await reserveNativeSessionCapture(
      "codex",
      ID,
      { ...scope, actingUserId: "actor-a" },
      env,
      options,
    );
    const captureA = actorA.capture();
    await discovered;
    let actorBStarted = false;
    const captureB = reserveNativeSessionCapture(
      "codex",
      ID,
      { ...scope, actingUserId: "actor-b" },
      env,
      options,
    ).then(async (actorB) => {
      actorBStarted = true;
      await appendFile(path, "actor-b\n");
      await actorB.capture();
    });
    await Bun.sleep(0);
    expect(actorBStarted).toBe(false);
    release();
    await captureA;
    setNativeSessionCaptureSealHookForTests(undefined);
    await captureB;
    await awaitNativeSessionCaptureDrainForTests("codex", ID);
    expect(
      calls.map((call) => ({
        actor: call.actingUser,
        data: Buffer.from(String(call.body.data_base64), "base64").toString(),
      })),
    ).toEqual([
      { actor: "actor-a", data: "actor-a\n" },
      { actor: "actor-b", data: "actor-b\n" },
    ]);
  });

  test("retries a transient seal for the same actor before admitting the next", async () => {
    const { path, env } = await fixture("codex", Buffer.from("actor-a\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls);
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    let attempts = 0;
    setNativeSessionCaptureSealHookForTests(async () => {
      attempts++;
      if (attempts === 1) {
        throw Object.assign(new Error("transient EMFILE"), { code: "EMFILE" });
      }
    });
    const actorA = await reserveNativeSessionCapture(
      "codex",
      ID,
      { ...scope, actingUserId: "actor-a" },
      env,
      options,
    );
    await actorA.capture();
    setNativeSessionCaptureSealHookForTests(undefined);
    const actorB = await reserveNativeSessionCapture(
      "codex",
      ID,
      { ...scope, actingUserId: "actor-b" },
      env,
      options,
    );
    await appendFile(path, "actor-b\n");
    await actorB.capture();
    await awaitNativeSessionCaptureDrainForTests("codex", ID);
    expect(attempts).toBe(2);
    expect(
      calls.map((call) => ({
        actor: call.actingUser,
        data: Buffer.from(String(call.body.data_base64), "base64").toString(),
      })),
    ).toEqual([
      { actor: "actor-a", data: "actor-a\n" },
      { actor: "actor-b", data: "actor-b\n" },
    ]);
  });

  test("drops an acknowledgment mismatch without retrying or retaining its spool", async () => {
    const { path, env } = await fixture("codex", Buffer.from("mismatch\n"));
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      actingUser: string | undefined;
    }> = [];
    const url = await endpoint(calls, false, undefined, (body) => ({
      chunk_index: body.chunk_index,
      accepted_bytes: 0,
    }));
    const options = {
      baseUrl: url,
      apiKey: "test",
      cloudUrl: "https://api.letta.com",
    };
    rememberNativeSession("codex", ID, scope, "https://api.letta.com");
    await sealNativeSession("codex", ID, scope, env, options);
    await expect(
      awaitNativeSessionCaptureDrainForTests("codex", ID),
    ).rejects.toThrow("acknowledgment mismatch");
    await Bun.sleep(350);
    expect(calls).toHaveLength(1);

    await appendFile(path, "next\n");
    await sealNativeSession("codex", ID, scope, env, options);
    await expect(
      awaitNativeSessionCaptureDrainForTests("codex", ID),
    ).rejects.toThrow("acknowledgment mismatch");
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.body.chunk_index)).toEqual([0, 1]);
    expect(
      Buffer.from(String(calls[1]?.body.data_base64), "base64").toString(),
    ).toBe("next\n");
  });

  test.each([
    ["rewrite", (path: string) => writeFile(path, "second\n")],
    ["truncation", (path: string) => writeFile(path, "x")],
  ] as const)(
    "fails closed on source %s during sealing",
    async (_name, mutate) => {
      const { path, env } = await fixture("codex", Buffer.from("first\n"));
      rememberNativeSession("codex", ID, scope, "https://api.letta.com");
      setNativeSessionCaptureSealHookForTests(async () => mutate(path));
      await expect(
        sealNativeSession("codex", ID, scope, env, {
          cloudUrl: "https://api.letta.com",
        }),
      ).rejects.toThrow(/changed|truncated/);
      setNativeSessionCaptureSealHookForTests(undefined);
      await expect(
        sealNativeSession("codex", ID, scope, env, {
          cloudUrl: "https://api.letta.com",
        }),
      ).resolves.toBeUndefined();
    },
  );
});
