import { expect, spyOn, test } from "bun:test";
import { uploadAgentFiles } from "@/backend/api/sandbox-files";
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
