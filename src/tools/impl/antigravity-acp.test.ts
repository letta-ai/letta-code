import { expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { withFakeAgy } from "@/test-utils/antigravity-fixture";
import { externalFileInput, validateAgentFiles } from "./agent-files";
import { listAntigravityModels } from "./antigravity-acp";
import {
  runAntigravityTurn,
  sendAntigravityMessage,
} from "./antigravity-session";

const acpTest = test.skipIf(process.platform === "win32");

acpTest(
  "config and notice updates leave the steer queued until the first prompt completes",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const options = { cwd, parentAgentId: "owner" };
      let resumeSessionId = "";
      let receipt: ReturnType<typeof sendAntigravityMessage> | undefined;
      const result = await runAntigravityTurn(
        {
          ...options,
          prompt: "metadata",
          onStarted: (id) => {
            resumeSessionId = id.slice("antigravity_".length);
          },
          onText: (text, phase) => {
            if (phase === "notice" && text === "Config loaded")
              receipt = sendAntigravityMessage(
                { ...options, resumeSessionId, prompt: "steer" },
                env,
                {},
              );
          },
        },
        env,
        {},
      );
      expect(receipt).toMatchObject({ mode: "steered", queued: true });
      expect(result.report).toBe("ready\n\nran after completion");
    }),
);

acpTest(
  "rediscovers authorized stdio servers on resume and keeps relay secrets off the wire",
  async () =>
    withFakeAgy(async (cwd, env) => {
      let allowed = true;
      const socket = join(cwd, "broker");
      const broker = createServer((_request, response) => {
        response.end(
          JSON.stringify({
            ok: true,
            value: {
              serverName: "remote",
              instructions: "",
              tools: allowed
                ? [{ name: "lookup", inputSchema: { type: "object" } }]
                : [],
            },
          }),
        );
      });
      broker.listen(socket);
      await once(broker, "listening");
      try {
        const launch = {
          ...env,
          LETTA_CODE_BIN: "letta",
          LETTA_MCP_SUBPROCESS_BROKER_SOCKET: socket,
          LETTA_MCP_SUBPROCESS_BROKER_KEY: "broker-secret",
          LETTA_API_KEY: "test-secret",
          TEST_AGY_RESUME: "1",
        };
        const options = { cwd, parentAgentId: "owner", prompt: "first" };
        const first = await runAntigravityTurn(options, launch, {});
        expect(first.success, first.error).toBe(true);
        const setup = async () =>
          JSON.parse(await readFile(join(cwd, "setup"), "utf8"));
        expect(await setup()).toMatchObject({
          method: "session/new",
          mcpServers: [
            {
              name: "remote",
              command: "letta",
              args: ["mcp", "serve"],
              env: [],
            },
          ],
          _meta: { antigravity: { eagerMcpServers: ["remote"] } },
        });
        allowed = false;
        const resumed = await runAntigravityTurn(
          { ...options, resumeSessionId: first.runtimeSessionId },
          launch,
          {},
        );
        expect(resumed.success, resumed.error).toBe(true);
        expect(await setup()).toMatchObject({
          method: "session/resume",
          mcpServers: [],
        });
      } finally {
        broker.close();
      }
    }, "1.5.26"),
);

acpTest("includes a validated preview only when ACP accepts images", async () =>
  withFakeAgy(async (cwd, env) => {
    const path = join(cwd, "pixel.png");
    await writeFile(
      path,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const files = await validateAgentFiles([path], async () => {});
    const input = await externalFileInput("inspect", files, "antigravity");
    for (const images of [undefined, "1"]) {
      await runAntigravityTurn(
        { ...input, cwd, parentAgentId: "owner" },
        {
          ...env,
          TEST_AGY_IMAGES: images,
          TEST_AGY_TURN: JSON.stringify({ report: "done" }),
        },
        {},
      );
      const blocks = JSON.parse(await readFile(join(cwd, "input"), "utf8"));
      expect(blocks[0].text).toContain(path);
      if (images)
        expect(blocks[1]).toMatchObject({
          type: "image",
          mimeType: "image/png",
          data: expect.any(String),
        });
      else expect(blocks).toHaveLength(1);
    }
  }),
);

acpTest(
  "distinguishes incompatible ACP from an empty model catalog",
  async () =>
    withFakeAgy(async (cwd, env) => {
      expect(await listAntigravityModels(cwd, env)).toEqual([]);
      await expect(
        listAntigravityModels(cwd, { ...env, TEST_AGY_PROTOCOL: "2" }),
      ).rejects.toThrow("ACP v1");
    }),
);

for (const [prompt, deadline, expected] of [
  ["stalled tool", 10_000, "unfinished tools"],
  ["silent", 15 * 60_000, "timed out"],
] as const)
  acpTest(
    `cancels a ${prompt} prompt and settles queued work before shutdown`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        const original = globalThis.setTimeout;
        const timers = spyOn(globalThis, "setTimeout").mockImplementation(
          Object.assign(
            (...[callback, ms, ...args]: Parameters<typeof setTimeout>) =>
              original(callback, ms === deadline ? 0 : ms, ...args),
            { __promisify__: original.__promisify__ },
          ),
        );
        try {
          const options = { cwd, parentAgentId: "owner" };
          let receipt: ReturnType<typeof sendAntigravityMessage> | undefined;
          const result = await runAntigravityTurn(
            {
              ...options,
              prompt,
              onStarted: (id) => {
                receipt = sendAntigravityMessage(
                  {
                    ...options,
                    prompt: "first",
                    resumeSessionId: id.slice("antigravity_".length),
                  },
                  env,
                  {},
                );
              },
            },
            env,
            {},
          );
          expect(result.success).toBe(false);
          expect(result.error).toContain(expected);
          expect(await receipt?.completion).toMatchObject({
            success: false,
            error: result.error,
          });
          expect(await readFile(join(cwd, "cancelled"), "utf8")).toBe("yes");
          expect(await readFile(join(cwd, "closed"), "utf8")).toBe("yes");
        } finally {
          timers.mockRestore();
        }
      }),
  );
