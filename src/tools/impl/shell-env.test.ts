import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { execFile } from "node:child_process";
import {
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  access,
  chmod,
  copyFile,
  readFile,
  realpath,
  stat,
  symlink,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  __orgCredentialsTestUtils,
  activateOrgCredentials,
} from "@/auth/org-credentials-session";
import { runWithRuntimeContext } from "@/runtime-context";
import { bash } from "@/tools/impl/bash";
import { exec_command } from "@/tools/impl/exec-command";
import {
  ensureLettaShimDir,
  getLettaShimDir,
  getShellEnv,
} from "@/tools/impl/shell-env";

interface RecordedRequest {
  url: string;
  authorization: string | undefined;
  hostedBackend: string | undefined;
}

const TRACKED_ENV_KEYS = [
  "LETTA_MEMFS_BASE_URL",
  "LETTA_MEMFS_GIT_PROXY_BASE_URL",
  "LETTA_MEMFS_BACKEND",
  "GIT_TERMINAL_PROMPT",
  "GCM_INTERACTIVE",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_CONFIG_COUNT",
] as const;

let savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];
const servers: Server[] = [];

function toGitConfigPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function writeAskpassScript(dir: string, markerPath: string): string {
  if (process.platform === "win32") {
    const scriptPath = join(dir, "fake-askpass.cmd");
    writeFileSync(
      scriptPath,
      `@echo off\r\necho invoked>>"${markerPath}"\r\nexit /b 1\r\n`,
      "utf8",
    );
    return scriptPath;
  }
  const scriptPath = join(dir, "fake-askpass.sh");
  writeFileSync(
    scriptPath,
    `#!/bin/sh\necho "$@" >> '${markerPath.replaceAll("'", "'\\''")}'\nexit 1\n`,
    { mode: 0o755 },
  );
  return scriptPath;
}

function createFixture(): {
  dir: string;
  globalConfig: string;
  helperMarker: string;
  askpassMarker: string;
  askpassScript: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "shell-env-memfs-git-"));
  tempDirs.push(dir);
  const helperMarker = join(dir, "helper-invoked");
  const askpassMarker = join(dir, "askpass-invoked");
  const askpassScript = writeAskpassScript(dir, askpassMarker);
  const helperMarkerPosix = toGitConfigPath(helperMarker).replaceAll(
    "'",
    "'\\''",
  );
  const globalConfig = join(dir, "global.gitconfig");
  writeFileSync(
    globalConfig,
    [
      "[credential]",
      `\thelper = "!f() { echo \\"$1\\" >> '${helperMarkerPosix}'; }; f"`,
      "[core]",
      `\taskPass = "${toGitConfigPath(askpassScript)}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  return { dir, globalConfig, helperMarker, askpassMarker, askpassScript };
}

async function startUnauthorizedServer(): Promise<{
  port: number;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    requests.push({
      url: req.url ?? "",
      authorization: req.headers.authorization,
      hostedBackend:
        typeof req.headers["x-letta-memfs-backend"] === "string"
          ? req.headers["x-letta-memfs-backend"]
          : undefined,
    });
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
    res.end("Unauthorized");
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }
  return { port: address.port, requests };
}

async function runGitLsRemote(
  cwd: string,
  targetUrl: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stderr: string }> {
  return await new Promise((resolve) => {
    execFile(
      "git",
      ["ls-remote", targetUrl],
      {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env,
      },
      (error, _stdout, stderr) => {
        const exitCode =
          error && "code" in error && typeof error.code === "number"
            ? error.code
            : error
              ? 1
              : 0;
        resolve({ status: exitCode, stderr: stderr ?? "" });
      },
    );
  });
}

function clearGitConfigProcessEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (
      key === "GIT_CONFIG_COUNT" ||
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete process.env[key];
    }
  }
}

beforeEach(() => {
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (
      TRACKED_ENV_KEYS.includes(key as (typeof TRACKED_ENV_KEYS)[number]) ||
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_")
    ) {
      savedEnv[key] = process.env[key];
    }
  }
  for (const key of TRACKED_ENV_KEYS) {
    if (!(key in savedEnv)) {
      savedEnv[key] = undefined;
    }
    delete process.env[key];
  }
  clearGitConfigProcessEnv();
  __orgCredentialsTestUtils.reset();
});

afterEach(async () => {
  __orgCredentialsTestUtils.reset();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  clearGitConfigProcessEnv();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("getShellEnv MemFS git authentication", () => {
  test("sends session Basic auth to rewritten proxy URL, suppresses helpers/askpass on MemFS, and preserves helpers on non-MemFS URLs", async () => {
    const fixture = createFixture();
    const { port, requests } = await startUnauthorizedServer();
    const token = "org-proxy-session-token";
    const expectedAuth = `Basic ${Buffer.from(`letta:${token}`).toString("base64")}`;

    activateOrgCredentials("org-test", "device-test", { apiKey: token });
    process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.LETTA_MEMFS_BACKEND = "hosted";
    process.env.GCM_INTERACTIVE = "always";
    process.env.GIT_TERMINAL_PROMPT = "1";
    process.env.GIT_ASKPASS = fixture.askpassScript;
    process.env.SSH_ASKPASS = fixture.askpassScript;

    const shellEnv = await getShellEnv();
    expect(shellEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(shellEnv.GCM_INTERACTIVE).toBe("never");
    expect(shellEnv.GIT_ASKPASS).toBe("");
    expect(shellEnv.SSH_ASKPASS).toBe("");

    const gitEnv: NodeJS.ProcessEnv = {
      ...shellEnv,
      GIT_CONFIG_GLOBAL: fixture.globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    const memfsResult = await runGitLsRemote(
      fixture.dir,
      "https://api.letta.com/v1/git/agent-123/state.git",
      gitEnv,
    );
    expect(memfsResult.status).not.toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]).toEqual({
      url: "/v1/git/agent-123/state.git/info/refs?service=git-upload-pack",
      authorization: expectedAuth,
      hostedBackend: "hosted",
    });
    expect(existsSync(fixture.helperMarker)).toBe(false);
    expect(existsSync(fixture.askpassMarker)).toBe(false);

    requests.length = 0;
    const otherResult = await runGitLsRemote(
      fixture.dir,
      `http://127.0.0.1:${port}/user/project.git`,
      gitEnv,
    );
    expect(otherResult.status).not.toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]).toEqual({
      url: "/user/project.git/info/refs?service=git-upload-pack",
      authorization: undefined,
      hostedBackend: undefined,
    });
    expect(existsSync(fixture.helperMarker)).toBe(true);
    expect(readFileSync(fixture.helperMarker, "utf8")).toContain("get");
    expect(existsSync(fixture.askpassMarker)).toBe(false);
  });

  test("suppresses askpass, GCM prompts, and global helpers with session token and no proxy", async () => {
    const fixture = createFixture();
    const { port, requests } = await startUnauthorizedServer();
    const token = "org-direct-session-token";
    const expectedAuth = `Basic ${Buffer.from(`letta:${token}`).toString("base64")}`;

    activateOrgCredentials("org-test", "device-test", { apiKey: token });
    process.env.LETTA_MEMFS_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.GCM_INTERACTIVE = "always";
    process.env.GIT_TERMINAL_PROMPT = "1";
    process.env.GIT_ASKPASS = fixture.askpassScript;
    process.env.SSH_ASKPASS = fixture.askpassScript;

    const shellEnv = await getShellEnv();
    expect(shellEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(shellEnv.GCM_INTERACTIVE).toBe("never");
    expect(shellEnv.GIT_ASKPASS).toBe("");
    expect(shellEnv.SSH_ASKPASS).toBe("");

    const result = await runGitLsRemote(
      fixture.dir,
      `http://127.0.0.1:${port}/v1/git/agent-456/state.git`,
      {
        ...shellEnv,
        GIT_CONFIG_GLOBAL: fixture.globalConfig,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    );
    expect(result.status).not.toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]).toEqual({
      url: "/v1/git/agent-456/state.git/info/refs?service=git-upload-pack",
      authorization: expectedAuth,
      hostedBackend: undefined,
    });
    expect(existsSync(fixture.helperMarker)).toBe(false);
    expect(existsSync(fixture.askpassMarker)).toBe(false);
  });

  test("suppresses global credential helpers for proxy URL even without a session token", async () => {
    const fixture = createFixture();
    const { port, requests } = await startUnauthorizedServer();

    process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.GCM_INTERACTIVE = "always";
    process.env.GIT_TERMINAL_PROMPT = "1";
    process.env.GIT_ASKPASS = fixture.askpassScript;
    process.env.SSH_ASKPASS = fixture.askpassScript;

    const shellEnv = await getShellEnv();
    const result = await runGitLsRemote(
      fixture.dir,
      "https://api.letta.com/v1/git/agent-789/state.git",
      {
        ...shellEnv,
        GIT_CONFIG_GLOBAL: fixture.globalConfig,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    );
    expect(result.status).not.toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]).toEqual({
      url: "/v1/git/agent-789/state.git/info/refs?service=git-upload-pack",
      authorization: undefined,
      hostedBackend: undefined,
    });
    expect(existsSync(fixture.helperMarker)).toBe(false);
    expect(existsSync(fixture.askpassMarker)).toBe(false);
  });
});

test("concurrent shell setup runs one hidden version probe and prepends the managed binary directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shell-probe-"));
  const saved = process.env.LETTA_CODE_TOOLS_DIR;
  const spy = spyOn(childProcess, "spawn");
  try {
    const win = process.platform === "win32";
    const file = join(dir, win ? "rg.exe" : "rg");
    if (win) await copyFile(process.execPath, file);
    else await symlink(process.execPath, file);
    process.env.LETTA_CODE_TOOLS_DIR = dir;
    const envs = await Promise.all(
      Array.from({ length: 100 }, () => getShellEnv()),
    );
    const calls = spy.mock.calls.filter(([command]) => command === file);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[2]).toMatchObject({ windowsHide: true });
    for (const env of envs) {
      const value = env.PATH ?? env.Path;
      expect(value?.split(win ? ";" : ":")).toContain(dir);
    }
  } finally {
    spy.mockRestore();
    if (saved === undefined) delete process.env.LETTA_CODE_TOOLS_DIR;
    else process.env.LETTA_CODE_TOOLS_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bash and exec_command share a cold probe and pass the same PATH, shim arguments, cwd and strict-mode override", async () => {
  const win = process.platform === "win32";
  const dir = await realpath(mkdtempSync(join(tmpdir(), "shell-probes-")));
  tempDirs.push(dir);
  const inheritedDir = mkdtempSync(join(dir, "path-"));
  const script = join(dir, "inspect.cjs");
  const file = join(dir, win ? "rg.exe" : "rg");
  if (win) await copyFile(process.execPath, file);
  else await symlink(process.execPath, file);
  writeFileSync(
    script,
    `
    const [arg, flags = ""] = process.argv.slice(2);
    require("node:fs").writeFileSync(process.env.SHELL_REPORT, JSON.stringify({
      arg, cwd: process.cwd(), userCwd: process.env.USER_CWD, path: process.env.PATH,
      strict: flags.includes("e") && flags.includes("u"),
    }));
  `,
  );
  const overrides = {
    PATH: [inheritedDir, process.env.PATH].join(delimiter),
    LETTA_CODE_TOOLS_DIR: dir,
    LETTA_CODE_BIN: process.execPath,
    LETTA_CODE_BIN_ARGS_JSON: JSON.stringify([script]),
    LETTA_CONFIG_DIR: dir,
    LETTA_SANDBOX: "1",
    LETTA_BASH_STRICT: "0",
    ...(win ? {} : { SHELL: "/bin/bash" }),
  };
  const saved = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]]),
  );
  const spy = spyOn(childProcess, "spawn");
  try {
    Object.assign(process.env, overrides);
    const command = win ? 'letta "two words"' : 'letta "two words" "$-"';
    for (const mode of win ? ["0"] : ["1", "0"]) {
      process.env.LETTA_BASH_STRICT = mode === "1" ? "0" : "1";
      const report = (tool: string) => ({
        SHELL_REPORT: join(dir, tool + mode + ".json"),
        LETTA_BASH_STRICT: mode,
      });
      const [a, b] = await runWithRuntimeContext(
        { workingDirectory: dir },
        () =>
          Promise.all([
            bash({
              command,
              variableEnv: report("bash"),
              foregroundYieldMs: 10_000,
            }),
            exec_command({
              cmd: command,
              login: false,
              yield_time_ms: 10_000,
              variableEnv: report("exec"),
            }),
          ]),
      );
      expect(a.status).toBe("success");
      expect(b.output).toContain("Process exited with code 0");
      const actual = JSON.parse(
        await readFile(report("bash").SHELL_REPORT, "utf8"),
      );
      expect(
        JSON.parse(await readFile(report("exec").SHELL_REPORT, "utf8")),
      ).toEqual(actual);
      expect(actual).toMatchObject({
        arg: "two words",
        cwd: dir,
        userCwd: dir,
        strict: mode === "1",
      });
      const entries: string[] = actual.path.split(delimiter);
      const inheritedIndex = entries.indexOf(inheritedDir);
      expect(entries[inheritedIndex - 1]).toBe(dir);
      expect(dirname(entries[inheritedIndex - 2] ?? "")).toBe(
        getLettaShimDir(),
      );
      if (!win) {
        await runWithRuntimeContext({ workingDirectory: dir }, () =>
          exec_command({
            cmd: command,
            shell: "/bin/bash",
            login: false,
            yield_time_ms: 10_000,
            variableEnv: report("explicit"),
          }),
        );
        expect(
          JSON.parse(await readFile(report("explicit").SHELL_REPORT, "utf8")),
        ).toEqual(actual);
      }
    }
    expect(spy.mock.calls.filter(([command]) => command === file)).toHaveLength(
      1,
    );
  } finally {
    spy.mockRestore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 30_000);

test("concurrent shim preparation preserves its arguments, reuses the file, and repairs an external replacement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shell-shim-"));
  const config = process.env.LETTA_CONFIG_DIR;
  const sandbox = process.env.LETTA_SANDBOX;
  const prevTmpDir = process.env.TMPDIR;
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const invocation = {
    command: "tool with spaces",
    args: ["first's argument"],
  };
  const configDir = join(dir, "readonly-config");
  const scratchDir = join(dir, "scratch");
  process.env.LETTA_CONFIG_DIR = configDir;
  process.env.LETTA_SANDBOX = "bwrap";
  process.env.TMPDIR = scratchDir;
  process.env.TEMP = scratchDir;
  process.env.TMP = scratchDir;
  try {
    expect(getLettaShimDir()).toBe(join(tmpdir(), "letta-code-shell-shim"));
    expect(getLettaShimDir()).not.toContain(configDir);
    const dirs = new Set(
      await Promise.all(
        Array.from({ length: 100 }, () => ensureLettaShimDir(invocation)),
      ),
    );
    expect(dirs.size).toBe(1);
    const shimDir = [...dirs][0];
    if (!shimDir) throw new Error("Missing shim directory");
    expect(shimDir).not.toContain(configDir);
    expect(existsSync(configDir)).toBe(false);
    const file = join(
      shimDir,
      process.platform === "win32" ? "letta.cmd" : "letta",
    );
    const initial = await readFile(file, "utf8");
    expect(initial).toContain(
      process.platform === "win32"
        ? '"first\'s argument"'
        : `'first'"'"'s argument'`,
    );
    const before = await stat(file, { bigint: true });
    await ensureLettaShimDir(invocation);
    expect((await stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
    writeFileSync(file, "a different command");
    await ensureLettaShimDir(invocation);
    expect(await readFile(file, "utf8")).toBe(initial);
    if (process.platform !== "win32") {
      await chmod(file, 0o644);
      expect(await ensureLettaShimDir(invocation)).toBe(shimDir);
      await access(file, constants.X_OK);
      expect(await readFile(file, "utf8")).toBe(initial);
    }
  } finally {
    if (config === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = config;
    if (sandbox === undefined) delete process.env.LETTA_SANDBOX;
    else process.env.LETTA_SANDBOX = sandbox;
    if (prevTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpDir;
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each returned shell PATH keeps its invocation after another shim is published", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shell-invocation-"));
  tempDirs.push(dir);
  const script = join(dir, "args.cjs");
  writeFileSync(
    script,
    "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
  );
  const overrides = {
    PATH: dir,
    LETTA_CODE_BIN: process.execPath,
    LETTA_CODE_BIN_ARGS_JSON: "",
    LETTA_CONFIG_DIR: dir,
    LETTA_SANDBOX: "1",
  };
  const saved = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, process.env[key]]),
  );
  try {
    Object.assign(process.env, overrides);
    const prepare = (arg: string) => {
      process.env.LETTA_CODE_BIN_ARGS_JSON = JSON.stringify([script, arg]);
      return getShellEnv();
    };
    const envs = await Promise.all([
      prepare("first"),
      prepare("second"),
      prepare("first"),
    ]);
    const win = process.platform === "win32";
    const results = await Promise.all(
      envs.map(async (env) => {
        const { stdout } = await promisify(execFile)(
          win ? process.env.ComSpec || "cmd.exe" : "/bin/sh",
          win ? ["/d", "/c", "letta suffix"] : ["-c", "letta suffix"],
          { cwd: dir, env },
        );
        return JSON.parse(stdout);
      }),
    );
    expect(results).toEqual([
      ["first", "suffix"],
      ["second", "suffix"],
      ["first", "suffix"],
    ]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
