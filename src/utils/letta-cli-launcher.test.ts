import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  LETTA_BIN_ARGS_ENV,
  resolveLettaCliLauncher,
  resolveLettaInvocation,
} from "./letta-cli-launcher";

describe("letta-cli-launcher", () => {
  test("prefers LETTA_CODE_BIN and parses JSON args while stripping outer quotes", () => {
    const launcher = resolveLettaCliLauncher(["-p", "hi"], {
      env: {
        LETTA_CODE_BIN: '"/custom/bin/letta"',
        [LETTA_BIN_ARGS_ENV]: JSON.stringify(["--extra", "1"]),
      },
      argv: ["/usr/bin/bun", "/repo/src/index.ts"],
      execPath: "/usr/bin/bun",
    });

    expect(launcher).toEqual({
      command: "/custom/bin/letta",
      args: ["--extra", "1", "-p", "hi"],
    });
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

  test("preserves #6075 packaged letta.js fast path when argv[0] matches execPath", () => {
    const launcher = resolveLettaCliLauncher(["-p", "hello"], {
      env: {},
      argv: ["/opt/node/bin/node", "dist/letta.js"],
      execPath: "/opt/node/bin/node",
      cwd: "/workspace",
    });

    expect(launcher).toEqual({
      command: "/opt/node/bin/node",
      args: [resolve("/workspace", "dist/letta.js"), "-p", "hello"],
    });
  });

  test("adds Bun text loaders for dev src/index.ts entrypoints", () => {
    const launcher = resolveLettaCliLauncher(["-p", "hello"], {
      env: {},
      argv: ["/home/u/.bun/bin/bun", "src/index.ts"],
      execPath: "/home/u/.bun/bin/bun",
      cwd: "/repo",
    });

    expect(launcher).toEqual({
      command: "/home/u/.bun/bin/bun",
      args: [
        "--loader=.md:text",
        "--loader=.mdx:text",
        "--loader=.txt:text",
        "run",
        resolve("/repo", "src/index.ts"),
        "-p",
        "hello",
      ],
    });
  });

  test("handles non-bun runtime on src/index.ts and generic .ts/.js/fallback entrypoints", () => {
    expect(
      resolveLettaCliLauncher(["--version"], {
        env: {},
        argv: ["/usr/bin/node", "/repo/src/index.ts"],
        execPath: "/usr/bin/node",
      }),
    ).toEqual({
      command: "/usr/bin/node",
      args: ["/repo/src/index.ts", "--version"],
    });

    expect(
      resolveLettaCliLauncher(["--flag"], {
        env: {},
        argv: ["/usr/bin/bun", "/tmp/probe.ts"],
        execPath: "/usr/bin/bun",
      }),
    ).toEqual({
      command: "/usr/bin/bun",
      args: ["/tmp/probe.ts", "--flag"],
    });

    expect(
      resolveLettaCliLauncher(["--flag"], {
        env: {},
        argv: ["node", "/tmp/cli.js"],
        execPath: "/usr/bin/node",
        platform: "linux",
      }),
    ).toEqual({
      command: "/tmp/cli.js",
      args: ["--flag"],
    });

    expect(
      resolveLettaCliLauncher(["--flag"], {
        env: {},
        argv: ["node", "C:\\app\\cli.js"],
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\app\\cli.js", "--flag"],
    });

    expect(
      resolveLettaCliLauncher(["--flag"], {
        env: {},
        argv: ["/usr/bin/node", "/usr/local/bin/letta"],
        execPath: "/usr/bin/node",
        platform: "linux",
      }),
    ).toEqual({
      command: "letta",
      args: ["--flag"],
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
