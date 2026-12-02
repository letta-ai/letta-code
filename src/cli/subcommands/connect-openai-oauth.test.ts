import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("fresh local ChatGPT login emits an authorization URL for this installation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "letta-connect-"));
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "src/index.ts",
        "--backend",
        "local",
        "connect",
        "openai-oauth",
      ],
      {
        cwd: resolve(import.meta.dir, "../../.."),
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: directory,
          USERPROFILE: directory,
          TMP: directory,
          TEMP: directory,
          TMPDIR: directory,
          LETTA_CODE_TELEM: "0",
          LETTA_CONFIG_DIR: directory,
          LETTA_LOCAL_BACKEND_DIR: join(directory, "backend"),
          LETTA_SKIP_KEYCHAIN_CHECK: "1",
          PATH: directory,
        },
        stdin: "ignore",
        timeout: 10000,
      },
    );
    const stdout = child.stdout.toString();
    const url = stdout.split("\n").find((line) => line.startsWith("https://"));
    if (!url) {
      throw new Error(
        `Missing authorization URL (exit code ${child.exitCode}, signal ${child.signalCode ?? "none"})\n` +
          `stdout: ${stdout.trim() || "(empty)"}\n` +
          `stderr: ${child.stderr.toString().trim() || "(empty)"}`,
      );
    }
    const { searchParams } = new URL(url);
    const settings = JSON.parse(
      await readFile(join(directory, "settings.json"), "utf8"),
    );
    expect(settings.deviceId).toBeString();
    expect(searchParams.get("ext_agent_host_id")).toBe(
      `urn:uuid:${settings.deviceId}`,
    );
    expect(searchParams.get("agent_name_hint")).toBe("Letta Code");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15000);
