import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createIsolatedCliTestEnv } from "@/test-utils/test-process-env";

test("sandbox transfers honor explicit Cloud targets instead of ambient sessions", async () => {
  const home = await mkdtemp(join(tmpdir(), "letta-sandbox-transfer-"));
  const agentId = `agent-${randomUUID()}`;
  const conversationId = `conv-${randomUUID()}`;
  const expiredConversationId = `conv-${randomUUID()}`;
  const sandboxes = new Map<string, Map<string, File>>();
  let transferRequests = 0;
  let conversationUploads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (
        pathname === `/v1/conversations/${conversationId}` &&
        request.method === "GET"
      ) {
        return Response.json({ id: conversationId, agent_id: agentId });
      }
      if (
        pathname === `/v1/conversations/${expiredConversationId}` &&
        request.method === "GET"
      ) {
        return Response.json({ id: expiredConversationId, agent_id: agentId });
      }
      if (
        /^\/v1\/agents\/[^/]+\/sandboxes$/.test(pathname) &&
        request.method === "POST"
      ) {
        if (pathname !== `/v1/agents/${agentId}/sandboxes`)
          return new Response(null, { status: 404 });
        transferRequests++;
        const body = (await request.json()) as {
          conversationId?: string;
          resumeOnly?: boolean;
        };
        const sandboxId = body.conversationId ?? "default";
        if (body.resumeOnly && !sandboxes.has(sandboxId)) {
          return Response.json({ code: "SANDBOX_EXPIRED" }, { status: 410 });
        }
        if (
          body.conversationId !== undefined &&
          body.conversationId !== conversationId &&
          body.conversationId !== expiredConversationId
        ) {
          return new Response(null, { status: 404 });
        }
        if (!sandboxes.has(sandboxId)) sandboxes.set(sandboxId, new Map());
        return Response.json({
          sandboxId,
          conversationId: body.conversationId ?? null,
        });
      }
      if (
        pathname === `/v1/conversations/${conversationId}/files` &&
        request.method === "POST" &&
        searchParams.get("computer") === "cloud"
      ) {
        const file = (await request.formData()).get("file");
        if (!(file instanceof File)) return new Response(null, { status: 400 });
        const path = `/root/downloads/${file.name}`;
        sandboxes.set(conversationId, new Map([[path, file]]));
        conversationUploads++;
        return Response.json({
          device_id: "cloud-device",
          files: [{ path, name: file.name }],
        });
      }
      const sandboxId = /^\/v1\/sandboxes\/([^/]+)\/files$/.exec(pathname)?.[1];
      const files = sandboxId ? sandboxes.get(sandboxId) : undefined;
      if (files && request.method === "POST") {
        transferRequests++;
        const file = (await request.formData()).get("file");
        if (!(file instanceof File)) return new Response(null, { status: 400 });
        const path = `/root/downloads/${file.name}`;
        files.set(path, file);
        return Response.json({
          files: [{ path, name: file.name, size: file.size }],
        });
      }
      if (files && request.method === "GET") {
        transferRequests++;
        const file = files.get(searchParams.get("path") ?? "");
        if (file) return new Response(file);
      }
      return new Response(null, { status: 404 });
    },
  });
  async function cli(args: string[], ambient: NodeJS.ProcessEnv = {}) {
    const artifact = process.env.LETTA_TEST_CLI_PATH;
    const child = Bun.spawn(
      [
        artifact ? "node" : process.execPath,
        ...(artifact
          ? []
          : ["--loader=.md:text", "--loader=.mdx:text", "--loader=.txt:text"]),
        artifact ? resolve(artifact) : resolve(import.meta.dir, "../index.ts"),
        "--backend",
        "cloud",
        "sandbox",
        ...args,
      ],
      {
        cwd: home,
        env: createIsolatedCliTestEnv({
          HOME: home,
          LETTA_BASE_URL: server.url.origin,
          LETTA_API_KEY: "local-desktop",
          LETTA_MEMFS_LOCAL: undefined,
          LETTA_DISABLE_MODS: "1",
          LETTA_SKIP_KEYCHAIN_CHECK: "1",
          LETTA_AGENT_ID: `agent-local-${randomUUID()}`,
          LETTA_CONVERSATION_ID: `conv-${randomUUID()}`,
          AGENT_ID: `agent-${randomUUID()}`,
          CONVERSATION_ID: `conv-${randomUUID()}`,
          ...ambient,
        }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 90000);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (timedOut) {
        throw new Error(
          `Sandbox CLI timed out after 90000ms: ${args.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`,
        );
      }
      return { stdout, stderr, code };
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const localPath = join(home, "payload.bin");
    const scenarios = [
      { target: conversationId, flags: ["--conversation", conversationId] },
      {
        target: "default",
        flags: ["--conversation", "default", "--agent", agentId],
      },
      { target: "default", flags: ["--agent", agentId] },
    ].map((scenario, i) => ({
      ...scenario,
      localPath: i === 0 ? localPath : join(home, `payload-${i}.bin`),
      payload: Buffer.from([0, 255, 128, 13, 10, i, 0, 254]),
      remotePath: "",
    }));
    for (const scenario of scenarios) {
      const { target, payload, localPath: uploadPath, flags } = scenario;
      await writeFile(uploadPath, payload);
      const upload = await cli(["upload", uploadPath, ...flags]);
      expect(upload.code, upload.stderr).toBe(0);
      const output = JSON.parse(upload.stdout);
      expect(output.conversationId).toBe(target);
      if (target === "default") expect(output.agentId).toBe(agentId);
      expect(output.files).toHaveLength(1);
      expect(output.files[0].size).toBe(payload.length);
      expect(output.files[0].path).toStartWith("/root/downloads/");
      scenario.remotePath = output.files[0].path;
    }
    expect(conversationUploads).toBe(1);
    expect([...sandboxes.keys()].sort()).toEqual([conversationId, "default"]);
    for (const { target, payload, remotePath, flags } of scenarios) {
      const destination = join(home, `download-${target}.bin`);
      const download = await cli([
        "download",
        remotePath,
        "--to",
        destination,
        ...flags,
      ]);
      expect(download.code, download.stderr).toBe(0);
      expect(JSON.parse(download.stdout)).toMatchObject({
        agentId,
        conversationId: target,
      });
      expect(await readFile(destination)).toEqual(payload);
    }
    const expiredDestination = join(home, "download-expired.bin");
    const expired = await cli([
      "download",
      "/root/downloads/payload.bin",
      "--to",
      expiredDestination,
      "--conversation",
      expiredConversationId,
    ]);
    expect(expired.code, expired.stdout).toBe(1);
    expect(expired.stdout.trim()).toBe("");
    expect(await Bun.file(expiredDestination).exists()).toBe(false);
    expect([...sandboxes.keys()].sort()).toEqual([conversationId, "default"]);
    const ambient = {
      LETTA_AGENT_ID: agentId,
      LETTA_CONVERSATION_ID: conversationId,
      AGENT_ID: agentId,
      CONVERSATION_ID: conversationId,
    };
    const legacy = await cli(["upload", localPath], ambient);
    expect(legacy.code, legacy.stderr).toBe(0);
    const ambientPath = JSON.parse(legacy.stdout).files[0].path;
    const requestsBeforeInvalidTargets = transferRequests;
    for (const action of ["upload", "download"]) {
      for (const flags of [
        ["--conversation", conversationId, "--agent", `agent-${randomUUID()}`],
        ["--conversation", `conv-${randomUUID()}`],
        ["--agent", `agent-${randomUUID()}`],
        ["--conversation", "default"],
        ["--agent", " "],
        ["--agent", agentId, "--conversation", ""],
      ]) {
        const failed = await cli(
          [action, action === "upload" ? localPath : ambientPath, ...flags],
          ambient,
        );
        expect(failed.code, failed.stdout).toBe(1);
        expect(failed.stderr).toContain("Error:");
        expect(failed.stdout.trim()).toBe("");
      }
    }
    expect(transferRequests).toBe(requestsBeforeInvalidTargets);
    expect([...sandboxes.keys()].sort()).toEqual([conversationId, "default"]);
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 360000);
