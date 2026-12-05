import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import { SignalRestClient } from "./client";

const servers: http.Server[] = [];

async function withSignalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error: unknown) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test server address");
  }
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        }),
    ),
  );
});

describe("SignalRestClient", () => {
  test("waits for asynchronous event handlers before resolving", async () => {
    const baseUrl = await withSignalServer((req, res) => {
      expect(req.method).toBe("GET");
      expect(req.url).toBe("/api/v1/events?account=%2B15555550100");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('id: 1\nevent: receive\ndata: {"ok":true}\n\n');
    });
    const client = new SignalRestClient({ baseUrl, account: "+15555550100" });
    const events: Array<{ id?: string; event?: string; data?: string }> = [];

    await client.streamEvents(async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(event);
    });

    expect(events).toEqual([
      { id: "1", event: "receive", data: '{"ok":true}' },
    ]);
  });

  test("does not include raw event data in handler failure errors", async () => {
    const baseUrl = await withSignalServer((req, res) => {
      expect(req.method).toBe("GET");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        'event: receive\ndata: {"envelope":{"dataMessage":{"message":"secret signal text"}}}\n\n',
      );
    });
    const client = new SignalRestClient({ baseUrl });

    let errorText = "";
    try {
      await client.streamEvents(() => {
        throw new Error("handler exploded");
      });
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
    }
    expect(errorText).toMatch(/data=<\d+ bytes>/);
    expect(errorText).not.toContain("secret signal text");
  });
});
