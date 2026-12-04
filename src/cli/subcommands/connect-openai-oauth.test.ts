import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("fresh local ChatGPT login emits an authorization URL for this installation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "letta-connect-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "src/index.ts",
        "--backend",
        "local",
        "connect",
        "openai-oauth",
      ],
      {
        cwd: resolve(import.meta.dir, "../../.."),
        env: {
          ...process.env,
          HOME: directory,
          LETTA_CONFIG_DIR: directory,
          LETTA_LOCAL_BACKEND_DIR: join(directory, "backend"),
          PATH: directory,
          DISPLAY: "",
          WAYLAND_DISPLAY: "",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const timeout = setTimeout(() => child.kill(), 10_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).finally(async () => {
      clearTimeout(timeout);
      if (child.exitCode === null) {
        child.kill();
        await child.exited;
      }
    });
    const url = stdout.split("\n").find((line) => line.startsWith("https://"));
    if (!url) {
      throw new Error(
        stderr ||
          `Missing authorization URL (CLI exited with ${child.signalCode ?? exitCode})`,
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
