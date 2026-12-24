import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { resolveGlobalConfigDir } from "@/utils/settings-path";

const discovery = z.object({
  version: z.literal(1),
  transport: z.enum(["unix", "pipe"]),
  endpoint: z.string().min(1),
  pid: z.number().int().positive(),
});

export async function openBrowserBridge(env: NodeJS.ProcessEnv) {
  const path =
    env.LETTA_BROWSER_BRIDGE_CONFIG ||
    join(resolveGlobalConfigDir(env), "browser-bridge.json");
  const { endpoint } = discovery.parse(
    JSON.parse(await readFile(path, "utf8")),
  );
  return new BrowserBridge(createConnection(endpoint));
}

export class BrowserBridge {
  private readonly lines;
  private readonly responses;

  constructor(private readonly socket: Socket) {
    this.lines = createInterface({ input: socket });
    this.responses = this.lines[Symbol.asyncIterator]();
    socket.write(
      `${JSON.stringify({ type: "register_client", sessionId: randomUUID() })}\n`,
    );
  }

  [Symbol.dispose]() {
    this.lines.close();
    this.socket.destroy();
  }

  async request<T = unknown>(
    action: string,
    params: Record<string, unknown> = {},
    browserId?: string,
    timeoutMs = 60_000,
  ): Promise<T> {
    if (
      action === "cdp.send" &&
      (params.method === "Page.bringToFront" ||
        params.method === "Target.activateTarget")
    )
      throw new Error("Foreground browser actions are disabled.");
    const id = randomUUID();
    const timer = setTimeout(
      () => this.socket.destroy(new Error("Browser bridge timed out.")),
      timeoutMs,
    );
    try {
      this.socket.write(
        `${JSON.stringify({ type: "request", id, browserId, action, params })}\n`,
      );
      for (;;) {
        const { done, value } = await this.responses.next();
        if (done) throw new Error("Browser bridge disconnected.");
        const response = JSON.parse(value);
        if (response.type !== "response" || response.id !== id) continue;
        if (response.ok === true) return response.result;
        const { code, message } = response.error;
        if (code === "NO_BROWSER_CONNECTED")
          throw new Error(
            "NO_BROWSER_CONNECTED: Open the browser and connect its bridge extension.",
          );
        if (code === "BRIDGE_PAUSED")
          throw new Error(
            "BRIDGE_PAUSED: Resume the browser bridge in the desktop app or extension.",
          );
        if (code === "EXTENSION_IFRAME_BLOCKED")
          throw new Error(
            "EXTENSION_IFRAME_BLOCKED: The bridge is healthy. A frame injected by another extension blocks debugger attachment. Recheck tabs_list or retry once the frame closes.",
          );
        if (code === "USER_TAKEN_OVER")
          throw new Error(
            `USER_TAKEN_OVER: The user took over this tab. Check tabs_list and confirm with the user before continuing. Do not retry or open an isolated browser. ${message}`,
          );
        throw new Error(`${code}: ${message}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
