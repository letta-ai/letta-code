import { expect, spyOn, test } from "bun:test";
import {
  ensureConversationSandbox,
  uploadAgentFiles,
} from "@/backend/api/sandbox-files";
import { runSandboxSubcommand } from "./sandbox";

async function upload(response: Response) {
  const requests: string[] = [];
  const payload = Buffer.from([0, 255, 1]);
  let received: ArrayBuffer | undefined;
  const output = spyOn(console, "log").mockImplementation(() => {});
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runSandboxSubcommand(
      ["upload", "sample.bin", "--conversation", "conv-target"],
      {
        initializeSettings: async () => {},
        isCloud: async () => true,
        statLocalPath: async () => ({ isFile: () => true }),
        readLocalFile: async () => payload,
        uploadConversation: (destination, form) =>
          uploadAgentFiles(destination, form, undefined, {
            getConfig: async () => ({
              baseUrl: "https://example.com",
              apiKey: "test",
            }),
            fetch: async (input, init) => {
              const request = new Request(
                input instanceof Request ? input.url : String(input),
                init,
              );
              const url = new URL(request.url);
              requests.push(`${request.method} ${url.pathname}${url.search}`);
              const file = (await request.formData()).get("file");
              if (file instanceof File) received = await file.arrayBuffer();
              return response;
            },
          }),
        retrieveConversation: async (id) => {
          requests.push(`lookup ${id}`);
          return { agent_id: "agent-target" };
        },
        ensureSandbox: async (agentId, conversationId) => {
          requests.push(`ensure ${agentId} ${conversationId}`);
          return {
            sandboxId: "sandbox-target",
            connectionName: "cloud",
            deviceId: "device",
            conversationId,
          };
        },
        uploadFile: async (id) => {
          requests.push(`upload ${id}`);
          return { files: [] };
        },
      },
    );
    return { code, requests, received, payload };
  } finally {
    output.mockRestore();
    errors.mockRestore();
  }
}

const route = "POST /v1/conversations/conv-target/files?computer=cloud";

test("uploads binary data using only the named conversation", async () => {
  const { code, requests, received, payload } = await upload(
    Response.json({
      device_id: "device",
      files: [{ name: "sample.bin", path: "/root/downloads/test/sample.bin" }],
    }),
  );
  expect(code).toBe(0);
  expect(requests).toEqual([route]);
  expect(new Uint8Array(received ?? [])).toEqual(new Uint8Array(payload));
});

test("uses the verified legacy target when the server lacks the files route", async () => {
  const { code, requests } = await upload(
    new Response("Cannot POST /v1/conversations/conv-target/files", {
      status: 404,
    }),
  );
  expect(code).toBe(0);
  expect(requests).toEqual([
    route,
    "lookup conv-target",
    "ensure agent-target conv-target",
    "upload sandbox-target",
  ]);
});

test.each([403, 404, 409])(
  "does not retry a conversation failure (%i) against a sandbox",
  async (status) => {
    const { code, requests } = await upload(
      Response.json({ error: "Conversation not found." }, { status }),
    );
    expect(code).toBe(1);
    expect(requests).toEqual([route]);
  },
);

async function download(response: () => Response) {
  const requests: string[] = [];
  const bodies: unknown[] = [];
  const writes: string[] = [];
  const output = spyOn(console, "log").mockImplementation(() => {});
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runSandboxSubcommand(
      ["download", "/root/downloads/a.bin", "--agent", "agent-target"],
      {
        initializeSettings: async () => {},
        isCloud: async () => true,
        ensureSandbox: (agentId, conversationId, options) =>
          ensureConversationSandbox(agentId, conversationId, options, {
            getConfig: async () => ({
              baseUrl: "https://example.com",
              apiKey: "test",
            }),
            fetch: async (input, init) => {
              const request = new Request(String(input), init);
              requests.push(
                `${request.method} ${new URL(request.url).pathname}`,
              );
              bodies.push(await request.json());
              return response();
            },
          }),
        downloadFile: async (id) => {
          requests.push(`download ${id}`);
          return new Uint8Array([1]);
        },
        writeLocalFile: async (path) => {
          writes.push(path);
        },
      },
    );
    return { code, requests, bodies, writes };
  } finally {
    output.mockRestore();
    errors.mockRestore();
  }
}

test("download resumes an existing sandbox without provisioning one", async () => {
  const { code, requests, bodies, writes } = await download(() =>
    Response.json({
      sandboxId: "sandbox-target",
      deviceId: "device",
      connectionName: "cloud",
      resumed: true,
    }),
  );
  expect(code).toBe(0);
  expect(bodies).toEqual([{ resumeOnly: true }]);
  expect(requests).toEqual([
    "POST /v1/agents/agent-target/sandboxes",
    "download sandbox-target",
  ]);
  expect(writes).toHaveLength(1);
});

test.each([
  [
    "an expired sandbox",
    () => Response.json({ code: "SANDBOX_EXPIRED" }, { status: 410 }),
  ],
  [
    "a sandbox that was not resumed",
    () =>
      Response.json({
        sandboxId: "sandbox-new",
        deviceId: "device",
        connectionName: "cloud",
        resumed: false,
      }),
  ],
])("download stops cleanly for %s", async (_label, response) => {
  const { code, requests, writes } = await download(response);
  expect(code).toBe(1);
  expect(requests).toEqual(["POST /v1/agents/agent-target/sandboxes"]);
  expect(writes).toEqual([]);
});
