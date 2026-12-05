import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpSubprocessBroker } from "@/backend/api/mcp-subprocess-broker";

test.each([false, true])(
  "computers list drains and exits with Desktop IPC=%s",
  async (desktopIpc) => {
    const home = await mkdtemp(join(tmpdir(), "letta-subcommand-exit-"));
    const preload = join(home, "exit-probe.cjs");
    await writeFile(
      preload,
      `process.once("beforeExit", () => {
      setTimeout(() => process.stderr.write("async-work-drained\\n"), 10);
    });`,
    );
    const response = { connections: [], hasNextPage: false };
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json(response),
    });
    const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
    const child = spawn(
      bundle ? "node" : process.execPath,
      ["--require", preload, bundle || "src/index.ts", "computers", "list"],
      {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          HOME: home,
          LETTA_API_KEY: "test-key",
          LETTA_BASE_URL: server.url.toString().replace(/\/$/, ""),
          LETTA_DEBUG: "0",
          LETTA_DESKTOP_CREDENTIALS_IPC: desktopIpc ? "1" : undefined,
          LETTA_LOCAL_BACKEND_EXPERIMENTAL: "0",
        },
        stdio: [
          "ignore",
          "pipe",
          "pipe",
          ...(desktopIpc ? ["ipc" as const] : []),
        ],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr?.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    child.on("message", (message) => {
      if ((message as { type?: string }).type === "desktop_credentials_ready") {
        child.send({ type: "desktop_credentials", accessToken: "test-key" });
      }
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const timeout = setTimeout(() => child.kill(), 10_000);
    try {
      const code = await exited;
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ ...response, nextCursor: null });
      expect(stderr).toContain("async-work-drained");
    } finally {
      clearTimeout(timeout);
      child.kill();
      server.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(
  process.platform !== "linux" || !process.env.LETTA_TEST_BUILT_ARTIFACT,
)(
  "one-shot shutdown with a silent provider or full pipe",
  async () => {
    await Bun.$`python3 scripts/integration/headless-sigterm.py`.cwd(
      resolve(import.meta.dir, ".."),
    );
  },
  180_000,
);

test("brokered entry reads stdin and files and preserves CLI result and fallback exit codes", async () => {
  const bundle = process.env.LETTA_TEST_CLI_BUNDLE
    ? resolve(import.meta.dir, "..", "dist", "letta.js")
    : undefined;
  const configDir = await mkdtemp(join(tmpdir(), "letta-mcp-call-"));
  const file = join(configDir, "args.json");
  await writeFile(file, '{"from":"file"}');
  let catalogRequests = 0;
  let catalogChanged = false;
  const broker = createMcpSubprocessBroker({
    agentId: "agent-test",
    catalogs: new Map(),
    getInheritedAgentId: async () => "agent-test",
    getScope: () => ({ agentId: "agent-test" }),
    getClient: async () => ({
      get: async (path) => {
        catalogRequests++;
        if (path.endsWith("/tools")) {
          const tools = [{ id: "tool-test", name: "echo" }];
          if (catalogChanged && catalogRequests > 4) {
            tools.push({ id: "tool-late", name: "late" });
          }
          return tools;
        }
        return [{ id: "server-test", server_name: "example" }];
      },
      post: async (path, options) =>
        path === "/v1/subagent-tools/list"
          ? { serverName: "example", instructions: "", tools: [] }
          : {
              status: "success",
              func_return: {
                content: [
                  { type: "text", text: JSON.stringify(options?.body) },
                ],
                isError: true,
              },
            },
    }),
  });
  const run = async (flags: string[], input?: string, name = "echo") => {
    const child = Bun.spawn(
      [
        bundle ? "node" : process.execPath,
        bundle ?? "src/cli-entry.ts",
        "mcp",
        "call",
        `mcp__example__${name}`,
        ...flags,
      ],
      {
        env: {
          ...process.env,
          ...broker.env,
          LETTA_AGENT_ID: "agent-other",
          LETTA_CODE_AGENT_ROLE: "subagent",
          LETTA_PARENT_AGENT_ID: "agent-test",
          LETTA_DESKTOP_CREDENTIALS_IPC: undefined,
          LETTA_LOCAL_BACKEND_EXPERIMENTAL: "0",
          LETTA_STARTUP_LOG_MARKER: undefined,
          LETTA_STARTUP_LOG_OWNER_PID: undefined,
          LETTA_CONFIG_DIR: configDir,
          LETTA_DEBUG: "0",
        },
        stdin: input === undefined ? "ignore" : new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };

  try {
    const fromStdin = await run(
      ["--agent=agent-test", "--args-file", "-"],
      '{"from":"stdin"}',
    );
    expect(fromStdin.code, fromStdin.stderr).toBe(2);
    expect(fromStdin.stderr).toBe("");
    expect(JSON.parse(fromStdin.stdout)).toEqual({
      content: [{ type: "text", text: '{"args":{"from":"stdin"}}' }],
      isError: true,
    });
    const fromFile = await run([
      "--agent-id",
      "agent-test",
      "--args-file",
      file,
    ]);
    expect(fromFile.code, fromFile.stderr).toBe(2);
    expect(JSON.parse(fromFile.stdout).content).toEqual([
      { type: "text", text: '{"args":{"from":"file"}}' },
    ]);
    expect(catalogRequests).toBe(2);

    const implicit = await run(["--args", "{}"]);
    expect(implicit.code, implicit.stderr).toBe(2);
    expect(catalogRequests).toBe(2);

    const malformed = await run(["--agent=agent-test", "--args", "[]"]);
    expect(malformed.code).toBe(1);
    expect(malformed.stdout).toBe("");
    expect(JSON.parse(malformed.stderr).error.code).toBe("mcp_error");
    expect(catalogRequests).toBe(2);

    if (bundle) {
      const unsupported = await run(["--agent=agent-test", "--json"]);
      expect(unsupported.code).toBe(1);
      expect(unsupported.stdout).toBe("");
      expect(unsupported.stderr).toContain("Unknown option '--json'");
      expect(catalogRequests).toBe(2);

      catalogChanged = true;
      const fallback = await run(
        ["--agent=agent-test", "--args-file", "-"],
        '{"from":"fallback"}',
        "late",
      );
      expect(fallback.code, fallback.stderr).toBe(2);
      expect(JSON.parse(fallback.stdout).content).toEqual([
        { type: "text", text: '{"args":{"from":"fallback"}}' },
      ]);
    }
  } finally {
    broker.close();
    await rm(configDir, { recursive: true, force: true });
  }
});
