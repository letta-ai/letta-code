import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
  ToolSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type BrowserBridge,
  openBrowserBridge,
} from "@/tools/impl/browser-bridge";
import { BROWSER_BRIDGE } from "@/tools/impl/browser-bridge-config";
import {
  type Cdp,
  click,
  evaluate,
  fill,
  pressKey,
  screenshot,
  snapshot,
} from "./browser-page";

const browser = { browserId: z.string().optional() };
const tab = { ...browser, tabId: z.number().int().positive() };
const ref = z
  .string()
  .regex(/^ref_[1-9]\d*$/)
  .optional();
const url = z.string().url();

function text(result: unknown): CallToolResult {
  const value =
    typeof result === "string" ? result : JSON.stringify(result ?? null);
  return { content: [{ type: "text", text: value }] };
}

export async function serveBrowser(
  transport: Transport,
  env: NodeJS.ProcessEnv = process.env,
) {
  const server = new Server(
    { name: BROWSER_BRIDGE, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const tools: Tool[] = [];
  const handlers = new Map<
    string,
    (args: unknown) => Promise<CallToolResult>
  >();
  type ShapeOutput<S extends z.ZodRawShape> = {
    [K in keyof S]: z.output<S[K]>;
  };

  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    call: (
      args: ShapeOutput<S>,
      bridge: BrowserBridge,
    ) => Promise<CallToolResult>,
  ) {
    const schema = z.object(shape);
    const { properties, required } = z.toJSONSchema(schema, {
      io: "input",
      target: "draft-7",
    });
    tools.push(
      ToolSchema.parse({
        name,
        description,
        inputSchema: { type: "object", properties, required },
      }),
    );
    handlers.set(name, async (args) => {
      const input = schema.parse(args) as ShapeOutput<S>;
      using bridge = await openBrowserBridge(env);
      return await call(input, bridge);
    });
  }
  function page<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    call: (cdp: Cdp, args: ShapeOutput<S>) => Promise<CallToolResult>,
  ) {
    tool(name, description, { ...tab, ...shape }, async (args, bridge) => {
      const cdp: Cdp = (method, params = {}) =>
        bridge.request(
          "cdp.send",
          { tabId: args.tabId, method, params },
          args.browserId,
        );
      return call(cdp, args);
    });
  }

  tool(
    "browser_status",
    "Check connected browsers, profile hints and bridge pause state.",
    {},
    async (_, bridge) => text(await bridge.request("bridge.status")),
  );
  tool(
    "tabs_list",
    "List open tabs with IDs, URLs, titles, active and restricted flags. On a managed tab, userTakenOver: true or active: true means the user stepped in.",
    {
      ...browser,
      dreamOnly: z.boolean().optional(),
      urlContains: z.string().optional(),
    },
    async ({ browserId, ...params }, bridge) =>
      text(await bridge.request("tabs.list", params, browserId)),
  );
  tool(
    "tab_open",
    "Open a background tab in the agent group without changing focus.",
    { ...browser, url: url.optional() },
    async ({ browserId, ...params }, bridge) =>
      text(await bridge.request("tabs.create", params, browserId)),
  );
  tool(
    "tab_close",
    "Close the specified tab.",
    tab,
    async ({ browserId, ...params }, bridge) =>
      text(await bridge.request("tabs.close", params, browserId)),
  );
  tool(
    "navigate",
    "Navigate a tab to a URL and wait for it to load.",
    { ...tab, url, timeoutMs: z.number().int().positive().optional() },
    async ({ browserId, ...params }, bridge) =>
      text(await bridge.request("tabs.navigate", params, browserId)),
  );
  page(
    "page_snapshot",
    "Read a compact accessibility tree with refs for click and fill in this tab.",
    {},
    async (cdp) => text(await snapshot(cdp)),
  );
  page(
    "page_screenshot",
    "Capture the viewport or full page as a PNG or JPEG without activating the tab.",
    {
      format: z.enum(["png", "jpeg"]).default("png"),
      fullPage: z.boolean().optional(),
    },
    async (cdp, { format, fullPage }) => {
      const data = await screenshot(cdp, format, fullPage);
      return {
        content: [{ type: "image", mimeType: `image/${format}`, data }],
      };
    },
  );
  page("page_text", "Read the visible text of the page.", {}, async (cdp) =>
    text(await evaluate(cdp, "document.body?.innerText ?? ''")),
  );
  page(
    "click",
    "Click a snapshot ref or viewport coordinates x and y in CSS pixels.",
    { ref, x: z.number().optional(), y: z.number().optional() },
    async (cdp, args) => {
      await click(cdp, args);
      return text("Clicked");
    },
  );
  page(
    "fill",
    "Insert text at a snapshot ref or CSS selector. Set clear to replace existing text.",
    {
      ref,
      selector: z.string().optional(),
      text: z.string(),
      clear: z.boolean().optional(),
    },
    async (cdp, args) => {
      await fill(cdp, args);
      return text("Filled");
    },
  );
  page(
    "press_key",
    "Send a key or chord such as Enter, ArrowDown or Control+a.",
    { key: z.string() },
    async (cdp, { key }) => {
      await pressKey(cdp, key);
      return text("Key sent");
    },
  );
  page(
    "scroll",
    "Scroll by CSS pixels at optional viewport coordinates. Positive deltaY scrolls down.",
    {
      deltaY: z.number(),
      deltaX: z.number().default(0),
      x: z.number().default(0),
      y: z.number().default(0),
    },
    async (cdp, { x, y, deltaX, deltaY }) => {
      await cdp("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
      });
      return text("Scrolled");
    },
  );
  page(
    "evaluate_js",
    "Evaluate a JavaScript expression in the tab and return its awaited value.",
    { expression: z.string() },
    async (cdp, { expression }) => text(await evaluate(cdp, expression)),
  );
  for (const [name, kind, description] of [
    [
      "console_messages",
      "console",
      "Read buffered console messages and optionally clear them.",
    ],
    [
      "network_requests",
      "network",
      "Read buffered network requests and optionally clear them.",
    ],
  ] as const) {
    tool(
      name,
      description,
      { ...tab, clear: z.boolean().optional() },
      async ({ browserId, ...params }, bridge) =>
        text(
          await bridge.request("cdp.events", { ...params, kind }, browserId),
        ),
    );
  }
  page(
    "handle_dialog",
    "Accept or dismiss a JavaScript dialog with optional prompt text.",
    { accept: z.boolean(), promptText: z.string().optional() },
    async (cdp, { accept, promptText }) => {
      await cdp("Page.handleJavaScriptDialog", { accept, promptText });
      return text("Dialog handled");
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const handler = handlers.get(params.name);
      if (!handler) throw new Error("Unknown browser tool.");
      return await handler(params.arguments ?? {});
    } catch (error) {
      return {
        ...text(error instanceof Error ? error.message : String(error)),
        isError: true,
      };
    }
  });
  await server.connect(transport);
  return server;
}

export async function runMcpServeBrowserSubcommand(): Promise<number> {
  await serveBrowser(new StdioServerTransport());
  return 0;
}
