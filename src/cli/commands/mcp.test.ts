import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpAdd, parseMcpAddArgs } from "@/cli/commands/mcp";
import { createBuffers } from "@/cli/helpers/accumulator";
import { closeClientMcpServers } from "@/mcp-runtime";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";

function parse(command: string) {
  return parseMcpAddArgs(command.split(" "));
}

describe("parseMcpAddArgs", () => {
  test("rejects malformed headers and unknown options", () => {
    for (const command of [
      "--transport http api https://example.com/mcp --header",
      "--transport http api https://example.com/mcp --header Authorization",
      "--transport http api https://example.com/mcp --header=Bearer",
      "--transport http api https://example.com/mcp --scope user",
      "--transport http api https://example.com/mcp --bearer-token-env-var TOKEN",
      "--transport http api https://example.com/mcp \\ --header",
      "--transport ftp api https://example.com/mcp",
    ]) {
      expect(parse(command).ok).toBe(false);
    }
  });

  test("accepts --flag=value headers and keeps stdio command args", () => {
    const http = parseMcpAddArgs([
      "--transport=http",
      "api",
      "https://example.com/mcp",
      "--header=Authorization: Bearer abc",
    ]);
    expect(http.ok && http.args.headers).toEqual({
      Authorization: "Bearer abc",
    });

    const stdio = parse("--transport stdio fs npx -y server --root .");
    expect(stdio.ok && stdio.args.args).toEqual([
      "-y",
      "server",
      "--root",
      ".",
    ]);
  });
});

describe("handleMcpAdd", () => {
  const originalHome = process.env.HOME;
  let testHome: string;

  beforeEach(async () => {
    await settingsManager.reset();
    testHome = await mkdtemp(join(tmpdir(), "letta-mcp-add-"));
    process.env.HOME = testHome;
    await settingsManager.initialize();
  });

  afterEach(async () => {
    await closeClientMcpServers();
    await settingsManager.reset();
    await removeTestDir(testHome);
    process.env.HOME = originalHome;
  });

  test("does not persist a server that fails to connect", async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const buffersRef = { current: createBuffers("agent-mcp") };
    try {
      await handleMcpAdd(
        {
          agentId: "agent-mcp",
          buffersRef,
          refreshDerived: () => {},
          setCommandRunning: () => {},
        },
        "/mcp add",
        `--transport http broken http://127.0.0.1:${port}/mcp --header "Authorization: Bearer x"`,
      );
    } finally {
      server.close();
    }

    const line = [...buffersRef.current.byId.values()].find(
      (candidate) => candidate.kind === "command",
    );
    expect(line?.kind === "command" && line.success).toBe(false);
    expect(settingsManager.getMcpServers("agent-mcp")).toEqual([]);
  });
});
