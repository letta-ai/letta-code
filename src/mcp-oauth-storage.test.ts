import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearMcpOAuthCredentials, createMcpOAuthSession } from "@/mcp-oauth";
import { mcpOAuthCredentialKey } from "@/mcp-oauth-identity";

const identity = [
  "agent-storage-test",
  "test",
  "https://example.test/mcp",
] as const;
const key = mcpOAuthCredentialKey(...identity);
let directory: string;
const envNames = [
  "LETTA_LOCAL_BACKEND_DIR",
  "LETTA_SKIP_KEYCHAIN_CHECK",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;
let original: Array<string | undefined>;

beforeEach(async () => {
  original = envNames.map((name) => process.env[name]);
  directory = await mkdtemp(join(tmpdir(), "mcp-storage-"));
  process.env.LETTA_LOCAL_BACKEND_DIR = directory;
});

afterEach(async () => {
  mock.restore();
  envNames.forEach((name, i) => {
    if (original[i] === undefined) delete process.env[name];
    else process.env[name] = original[i];
  });
  await rm(directory, { recursive: true, force: true });
});

async function save(token: string) {
  const session = await createMcpOAuthSession(...identity, {
    interactive: true,
  });
  if (!session) throw new Error("missing session");
  try {
    await session.authProvider.saveTokens({
      access_token: token,
      token_type: "Bearer",
    });
  } finally {
    await session.close();
  }
}

async function reopen() {
  const session = await createMcpOAuthSession(...identity, {
    interactive: false,
  });
  try {
    return (await session?.authProvider.tokens())?.access_token;
  } finally {
    await session?.close();
  }
}

test("file-backed credentials survive reopen and rotation and clear with the keychain available again", async () => {
  process.env.LETTA_SKIP_KEYCHAIN_CHECK = "1";
  await save("first");
  expect(await reopen()).toBe("first");
  const files = await readdir(directory, { recursive: true });
  const credential = files.find((path) => path.endsWith(key));
  if (!credential) throw new Error("missing credential file");
  if (process.platform !== "win32") {
    expect((await stat(join(directory, credential))).mode & 0o777).toBe(0o600);
  }
  delete process.env.LETTA_SKIP_KEYCHAIN_CHECK;
  process.env.DBUS_SESSION_BUS_ADDRESS = "test";
  const get = spyOn(Bun.secrets, "get").mockResolvedValue(null);
  await save("second");
  expect(await reopen()).toBe("second");
  expect(await clearMcpOAuthCredentials(...identity)).toBe(true);
  expect(get).not.toHaveBeenCalled();
  expect(await reopen()).toBeUndefined();
});

test("keychain failures reject without switching stores or acknowledging a stale token", async () => {
  delete process.env.LETTA_SKIP_KEYCHAIN_CHECK;
  process.env.DBUS_SESSION_BUS_ADDRESS = "test";
  const values = new Map<string, string>();
  const get = spyOn(Bun.secrets, "get").mockImplementation(
    async ({ name }) => values.get(name) ?? null,
  );
  const set = spyOn(Bun.secrets, "set").mockImplementation(
    async ({ name, value }) => {
      values.set(name, value);
    },
  );
  const del = spyOn(Bun.secrets, "delete").mockImplementation(
    async ({ name }) => values.delete(name),
  );
  await save("first");
  set.mockRejectedValueOnce(new Error("write denied"));
  await expect(save("second")).rejects.toThrow("write denied");
  expect(await reopen()).toBe("first");
  del.mockRejectedValueOnce(new Error("delete denied"));
  await expect(clearMcpOAuthCredentials(...identity)).rejects.toThrow(
    "delete denied",
  );
  get.mockRejectedValueOnce(new Error("read denied"));
  await expect(reopen()).rejects.toThrow("read denied");
  expect(await reopen()).toBe("first");
  expect(await clearMcpOAuthCredentials(...identity)).toBe(true);
  expect(await reopen()).toBeUndefined();
});

test("clearing missing current and legacy credentials leaves no backend choice", async () => {
  process.env.LETTA_SKIP_KEYCHAIN_CHECK = "1";
  const ids = [identity[0], identity[1], "https://example.test/"] as const;
  expect(await clearMcpOAuthCredentials(...ids)).toBe(false);
  const markers = async () =>
    (await readdir(directory, { recursive: true })).filter((path) =>
      path.endsWith(".backend"),
    );
  expect(await markers()).toEqual([]);
  await save("first");
  const [marker] = await markers();
  if (!marker) throw new Error("missing backend marker");
  await rm(join(directory, marker.slice(0, -".backend".length)));
  expect(await clearMcpOAuthCredentials(...identity)).toBe(false);
  expect(await markers()).toEqual([]);
});
