import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  electronRunAsNodeEnv,
  LETTA_BIN_ARGS_ENV,
  resolveLettaCliLauncher,
  resolveLettaInvocation,
} from "./letta-cli-launcher";

describe("letta-cli-launcher", () => {
  test("only the Electron executable gets Node mode when relaunching the CLI", () => {
    const runtime = "/opt/Electron";
    const launcher = resolveLettaCliLauncher([], {
      argv: [runtime, "/app/letta.js"],
      env: {},
      execPath: runtime,
    });
    expect(electronRunAsNodeEnv(launcher.command, runtime, "linux")).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(
      electronRunAsNodeEnv("/opt/bin/../Electron", "/opt/./Electron", "linux"),
    ).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    const external = resolveLettaCliLauncher([], {
      env: { LETTA_CODE_BIN: "/opt/electron" },
      execPath: runtime,
    });
    expect(electronRunAsNodeEnv(external.command, runtime, "linux")).toEqual(
      {},
    );
    expect(electronRunAsNodeEnv(process.execPath)).toEqual({});
  });

  test("matches Windows CLI overrides by normalized Electron executable path", () => {
    const runtime = "C:\\Program Files\\Letta\\Letta.exe";
    const launcher = resolveLettaCliLauncher([], {
      env: { LETTA_CODE_BIN: "c:/PROGRAM FILES/Letta/bin/../letta.EXE" },
      execPath: runtime,
      platform: "win32",
    });
    expect(electronRunAsNodeEnv(launcher.command, runtime, "win32")).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(
      electronRunAsNodeEnv(
        "C:/Program Files/Letta/../Other/Letta.exe",
        runtime,
        "win32",
      ),
    ).toEqual({});
  });

  test("ignores malformed LETTA_CODE_BIN_ARGS_JSON safely", () => {
    const invocation = resolveLettaInvocation(
      {
        LETTA_CODE_BIN: "'/custom/letta'",
        [LETTA_BIN_ARGS_ENV]: "{invalid",
      },
      ["/usr/bin/node", "/app/letta.js"],
      "/usr/bin/node",
    );

    expect(invocation).toEqual({
      command: "/custom/letta",
      args: [],
    });
  });

  test.skipIf(process.platform === "win32")(
    "launches a packaged letta.js entrypoint with the parent runtime on a minimal PATH",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "letta-cli-launcher-"));
      try {
        const entrypoint = join(directory, "letta.js");
        writeFileSync(
          entrypoint,
          "#!/usr/bin/env node\nconsole.log(process.execPath, process.argv[2]);\n",
          { mode: 0o755 },
        );
        const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
        const launcher = resolveLettaCliLauncher(["child"], {
          env,
          argv: [process.execPath, entrypoint],
        });

        const result = spawnSync(launcher.command, launcher.args, {
          env,
          encoding: "utf8",
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(result.stdout.trim()).toBe(`${process.execPath} child`);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
