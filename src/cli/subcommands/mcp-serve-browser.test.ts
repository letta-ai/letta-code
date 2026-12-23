import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openBrowserBridge } from "@/tools/impl/browser-bridge";
import { discoverBrowserBridgeConfig } from "@/tools/impl/browser-bridge-config";
import {
  codexMcpConfigArgs,
  discoverCloudToolsConfig,
  nativeMcpServers,
} from "@/tools/impl/cloud-tools-config";
import { getMcpRelayEnv } from "@/utils/mcp-relay-env";
import { serveBrowser } from "./mcp-serve-browser";

interface Request {
  action: string;
  browserId?: string;
  params: { tabId: number; method: string; params: Record<string, unknown> };
}

async function host(reply: (request: Request) => unknown) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-"));
  const pipe = process.platform === "win32";
  const endpoint = pipe ? `\\\\.\\pipe\\${randomUUID()}` : join(dir, "socket");
  const server = createServer((socket) => {
    let registered = false;
    createInterface({ input: socket }).on("line", (line) => {
      const message = JSON.parse(line);
      if (!registered) {
        expect(message.type).toBe("register_client");
        expect(message.sessionId).toMatch(/^[\da-f-]{36}$/);
        registered = true;
        return;
      }
      expect(message.type).toBe("request");
      expect(message.id).toMatch(/^[\da-f-]{36}$/);
      const response = reply(message);
      socket.write('{"type":"response","id":"unrelated","ok":true}\n');
      const body =
        response instanceof Error
          ? {
              ok: false,
              error: {
                code: response.message,
                message: response.cause ?? "blocked",
              },
            }
          : { ok: true, result: response };
      socket.write(
        `${JSON.stringify({ type: "response", id: message.id, ...body })}\n`,
      );
    });
  });
  server.listen(endpoint);
  await once(server, "listening");
  return {
    dir,
    env: { LETTA_CONFIG_DIR: dir, LETTA_CODE_BIN: "letta", CODEX_HOME: dir },
    publish: () =>
      writeFile(
        join(dir, "browser-bridge.json"),
        JSON.stringify({
          version: 1,
          transport: pipe ? "pipe" : "unix",
          pid: process.pid,
          endpoint,
        }),
      ),
    async [Symbol.asyncDispose]() {
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("only a connected browser reaches harness configs and survives Cursor relay setup", async () => {
  const connectedBrowsers: { browserId: string }[] = [];
  await using fixture = await host(({ action }) => {
    expect(action).toBe("bridge.status");
    return { paused: false, connectedBrowsers };
  });
  const { dir, env } = fixture;
  expect(await discoverBrowserBridgeConfig(env)).toBeNull();
  await fixture.publish();
  expect(await discoverBrowserBridgeConfig(env)).toBeNull();
  connectedBrowsers.push({ browserId: "one" });
  const override = join(dir, "browser-bridge.json");
  const custom = await discoverBrowserBridgeConfig({
    LETTA_CONFIG_DIR: join(dir, "other"),
    LETTA_BROWSER_BRIDGE_CONFIG: override,
  });
  expect(custom?.env?.LETTA_BROWSER_BRIDGE_CONFIG).toBe(override);
  const browser = await discoverBrowserBridgeConfig(env);
  expect(browser?.args).toEqual(["mcp", "serve-browser"]);
  const cloud = {
    name: "remote",
    command: "letta",
    args: ["mcp", "serve"],
    env: { LETTA_API_KEY: "fixture" },
  };
  const servers = { browser, cloud };
  const claude = nativeMcpServers(servers, "claude-code");
  expect(claude["browser-bridge"]?.env).toEqual({ LETTA_CONFIG_DIR: dir });
  expect(JSON.stringify(claude)).not.toContain("fixture");
  const cursor = nativeMcpServers(servers, "cursor");
  for (const name of ["remote", "browser-bridge"]) {
    expect(getMcpRelayEnv(cloud.env, cursor[name]?.env)).toEqual(
      name === "remote" ? cloud.env : { ...cloud.env, LETTA_CONFIG_DIR: dir },
    );
  }
  await writeFile(
    join(dir, "config.toml"),
    '[mcp_servers."browser_bridge"]\ncommand = "custom"\n',
  );
  const args = await codexMcpConfigArgs(servers, env, dir);
  expect(args).toContain(
    'mcp_servers.browser_bridge-subagent.env_vars=["LETTA_CONFIG_DIR"]',
  );
  expect(args).toContain('mcp_servers.remote.args=["mcp","serve"]');
  expect(args.join(" ")).not.toContain("fixture");
});

test("stdio servers preserve Electron Node mode through native harness configuration", async () => {
  await using fixture = await host(() => ({ connectedBrowsers: [{}] }));
  await fixture.publish();
  const { dir, env } = fixture;
  const runtimeEnv = { ...env, LETTA_CODE_BIN: process.execPath };
  const client = {
    get: async () => null,
    post: async () => ({
      serverName: "remote",
      instructions: "",
      tools: [{ name: "lookup", inputSchema: { type: "object" } }],
    }),
  };
  const previous = process.versions.electron;
  Object.assign(process.versions, { electron: "32.0.0" });
  try {
    const browser = await discoverBrowserBridgeConfig(runtimeEnv);
    const cloud = await discoverCloudToolsConfig(runtimeEnv, client);
    expect(browser?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(cloud?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    const servers = { browser, cloud };
    for (const harness of ["cursor", "claude-code"] as const) {
      const configs = nativeMcpServers(servers, harness);
      expect(configs.remote?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(configs["browser-bridge"]?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    }
    const args = await codexMcpConfigArgs(servers, runtimeEnv, dir);
    for (const name of ["remote", "browser_bridge"]) {
      expect(args).toContain(
        `mcp_servers.${name}.env.ELECTRON_RUN_AS_NODE="1"`,
      );
    }
    const external = await discoverCloudToolsConfig(env, client);
    expect(external?.env).toEqual({});
  } finally {
    if (previous === undefined)
      Reflect.deleteProperty(process.versions, "electron");
    else Object.assign(process.versions, { electron: previous });
  }
});

test("MCP refs route trusted input to the originating tab and browser over NDJSON", async () => {
  const commands: Request["params"][] = [];
  await using fixture = await host(({ action, browserId, params }) => {
    if (action === "tabs.list") return new Error("BRIDGE_PAUSED");
    expect(browserId).toBe("one");
    expect(action).toBe("cdp.send");
    expect(params.tabId).toBe(17);
    commands.push(params);
    switch (params.method) {
      case "Accessibility.getFullAXTree":
        return {
          nodes: [
            { nodeId: "1", role: { value: "generic" }, childIds: ["2"] },
            {
              nodeId: "2",
              role: { value: "textbox" },
              name: { value: "Name" },
              backendDOMNodeId: 47,
            },
          ],
        };
      case "DOM.getBoxModel":
        return { model: { border: [10, 10, 80, 10, 80, 30, 10, 30] } };
      case "Page.captureScreenshot":
        return params.params.format === "jpeg"
          ? { data: "YWJj" }
          : new Error("CAPTURE_FAILED");
      default:
        return {};
    }
  });
  await fixture.publish();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = await serveBrowser(serverTransport, fixture.env);
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(clientTransport);
    const call = (name: string, args = {}) =>
      client.callTool({
        name,
        arguments: { browserId: "one", tabId: 17, ...args },
      });
    const first = await call("page_snapshot");
    const ref = JSON.stringify(first.content).match(/ref_\d+/)?.[0];
    expect(ref).toBeDefined();
    expect((await call("page_snapshot")).content).toEqual(first.content);
    await call("click", { ref });
    await call("fill", { ref, text: "Ada", clear: true });
    expect(
      commands.slice(2).map(({ method, params }) => [method, params.type]),
    ).toEqual([
      ["DOM.scrollIntoViewIfNeeded", undefined],
      ["DOM.getBoxModel", undefined],
      ["Input.dispatchMouseEvent", "mouseMoved"],
      ["Input.dispatchMouseEvent", "mousePressed"],
      ["Input.dispatchMouseEvent", "mouseReleased"],
      ["DOM.focus", undefined],
      ...Array(2)
        .fill([
          ["Input.dispatchKeyEvent", "keyDown"],
          ["Input.dispatchKeyEvent", "keyUp"],
        ])
        .flat(),
      ["Input.insertText", undefined],
    ]);
    expect(commands[2]?.params.backendNodeId).toBe(47);
    expect(commands[5]?.params).toMatchObject({ x: 45, y: 20, button: "left" });
    expect(commands[7]?.params.backendNodeId).toBe(47);
    expect(commands.at(-1)?.params.text).toBe("Ada");
    expect((await call("page_screenshot", { format: "jpeg" })).content).toEqual(
      [{ type: "image", mimeType: "image/jpeg", data: "YWJj" }],
    );
    expect((await call("page_screenshot")).isError).toBe(true);
    expect(commands.at(-1)?.method).toBe("Page.stopScreencast");
    expect((await call("tabs_list")).isError).toBe(true);
    using bridge = await openBrowserBridge(fixture.env);
    for (const method of ["Page.bringToFront", "Target.activateTarget"]) {
      await expect(bridge.request("cdp.send", { method })).rejects.toThrow();
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("tabs_list forwards filters and reports tab access errors through MCP", async () => {
  const filters = { dreamOnly: true, urlContains: "example.org" };
  const liveTab = "Checkout (https://example.org/checkout)";
  await using fixture = await host(({ action, browserId, params }) => {
    expect(browserId).toBe("one");
    if (action === "tabs.list") return params;
    expect(action).toBe("cdp.send");
    return params.tabId === 17
      ? new Error("USER_TAKEN_OVER", { cause: liveTab })
      : new Error("EXTENSION_IFRAME_BLOCKED");
  });
  await fixture.publish();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = await serveBrowser(serverTransport, fixture.env);
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(clientTransport);
    const call = (name: string, args = {}) =>
      client.callTool({ name, arguments: { browserId: "one", ...args } });
    expect((await call("tabs_list")).content).toEqual([
      { type: "text", text: "{}" },
    ]);
    expect((await call("tabs_list", filters)).content).toEqual([
      { type: "text", text: JSON.stringify(filters) },
    ]);
    const takeover = await call("page_snapshot", { tabId: 17 });
    expect(takeover.isError).toBe(true);
    expect(JSON.stringify(takeover.content)).toContain(liveTab);
    expect(JSON.stringify(takeover.content)).toContain("tabs_list");
    const blocked = await call("page_snapshot", { tabId: 18 });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain(
      "EXTENSION_IFRAME_BLOCKED",
    );
    expect(JSON.stringify(blocked.content)).toContain("tabs_list");
  } finally {
    await client.close();
    await server.close();
  }
});
