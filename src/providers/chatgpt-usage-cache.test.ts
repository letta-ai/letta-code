import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProviderOAuthAuth } from "@/backend/dev/pi-oauth";
import { setLocalOAuthProvider } from "@/backend/local/local-provider-auth-store";
import {
  type ReadChatGPTUsageInput,
  readChatGPTUsage,
} from "./chatgpt-usage-service";

const originalRoot = process.env.LETTA_LOCAL_BACKEND_DIR;
const originalKey = process.env.LETTA_API_KEY;
const roots: string[] = [];

afterEach(() => {
  if (originalRoot === undefined) delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = originalRoot;
  if (originalKey === undefined) delete process.env.LETTA_API_KEY;
  else process.env.LETTA_API_KEY = originalKey;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function newRoot() {
  const root = mkdtempSync(join(tmpdir(), "usage-cache-"));
  roots.push(root);
  return root;
}

function connect(providerName: string, access: string, storageDir?: string) {
  setLocalOAuthProvider({
    providerName,
    providerType: "chatgpt_oauth",
    storageDir,
    auth: { type: "oauth", access, expires: Date.now() + 3600000 },
  });
}

async function expectPlan(
  input: ReadChatGPTUsageInput,
  plan: string,
  expected: string,
) {
  const result = await readChatGPTUsage({
    ...input,
    fetch: Object.assign(async () => Response.json({ plan_type: plan }), {
      preconnect: fetch.preconnect,
    }),
  });
  expect(result.success && result.usage.planType).toBe(expected);
}

test("replacing local OAuth credentials without an account ID invalidates cached usage", async () => {
  const input = { providerName: "swap", storageDir: newRoot() };
  connect(input.providerName, "first", input.storageDir);
  await expectPlan(input, "plus", "plus");
  await expectPlan(input, "unused", "plus");
  connect(input.providerName, "second", input.storageDir);
  await expectPlan(input, "pro", "pro");
});

test("local usage follows the default storage root even with identical credentials", async () => {
  const input = { providerName: "roots" };
  process.env.LETTA_LOCAL_BACKEND_DIR = newRoot();
  connect(input.providerName, "same");
  await expectPlan(input, "plus", "plus");
  process.env.LETTA_LOCAL_BACKEND_DIR = newRoot();
  connect(input.providerName, "same");
  await expectPlan(input, "pro", "pro");
});

test("API usage follows the active credential at the same endpoint and provider", async () => {
  const input = {
    target: "api" as const,
    providerName: "cloud",
    getSettings: async () => ({}),
  };
  process.env.LETTA_API_KEY = "first";
  await expectPlan(input, "plus", "plus");
  await expectPlan(input, "unused", "plus");
  process.env.LETTA_API_KEY = "second";
  await expectPlan(input, "pro", "pro");
});

test("a local cache hit skips OAuth refresh after the access token expires", async () => {
  const input = { providerName: "expires", storageDir: newRoot() };
  const oauth = getProviderOAuthAuth("openai-codex");
  if (!oauth) throw new Error("Missing openai-codex OAuth provider");
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const refresh = spyOn(oauth, "refresh").mockImplementation(
    async (credential) => ({
      ...credential,
      access: "renewed",
      expires: start + 3600000,
    }),
  );
  try {
    setLocalOAuthProvider({
      ...input,
      providerType: "chatgpt_oauth",
      auth: { type: "oauth", access: "original", expires: start + 1000 },
    });
    await expectPlan(input, "plus", "plus");
    clock.mockReturnValue(start + 2000);
    await expectPlan(input, "unused", "plus");
    expect(refresh).toHaveBeenCalledTimes(0);
    await expectPlan({ ...input, forceRefresh: true }, "pro", "pro");
    expect(refresh).toHaveBeenCalledTimes(1);
    await expectPlan(input, "unused", "pro");
  } finally {
    refresh.mockRestore();
    clock.mockRestore();
  }
});
