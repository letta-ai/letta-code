import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runWithRuntimeContext } from "@/runtime-context";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";
import { SANDBOX_ENV_VAR } from "@/sandbox/spec";
import { requireOsSandboxBackend } from "@/test-utils/sandbox-fixture";
import { glob } from "./glob";
import { grep } from "./grep";
import {
  ensureRipgrep,
  getRipgrepBinDir,
  getRipgrepPath,
} from "./ripgrep-manager";

const win = process.platform === "win32";
const rg = win ? "rg.exe" : "rg";
const tar = win
  ? join(
      process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows",
      "System32",
      "tar.exe",
    )
  : "tar";
let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "rg-probe-")));
  env = {
    ...process.env,
    LETTA_CODE_TOOLS_DIR: join(root, "managed"),
    PATH: join(root, "bin"),
    LETTA_CODE_OFFLINE: "1",
  };
  await Promise.all(["managed", "bin"].map((dir) => mkdir(join(root, dir))));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

async function executable(file: string, script = "exit 0") {
  if (win) await copyFile(tar, file);
  else await writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

test("managed, system, bundled and offline resolutions follow executable changes", async () => {
  const managed = join(root, "managed", rg);
  const system = join(root, "bin", rg);
  const bundled = join(root, rg);
  const options = { env, bundledPath: bundled };
  await executable(bundled);
  expect(await getRipgrepPath(options)).toBe(bundled);
  expect(await getRipgrepBinDir(options)).toBe(root);
  await executable(system);
  expect(await getRipgrepPath(options)).toBe("rg");
  expect(await getRipgrepBinDir(options)).toBeUndefined();
  await executable(managed);
  expect(await getRipgrepPath(options)).toBe(managed);
  await rm(managed);
  expect(await getRipgrepPath(options)).toBe("rg");
  expect(
    await getRipgrepPath({
      ...options,
      env: { ...env, PATH: root },
      bundledPath: null,
    }),
  ).toBe("rg");
  expect(
    await getRipgrepPath({
      ...options,
      env: { ...env, PATH: join(root, "empty") },
    }),
  ).toBe(bundled);
  await rm(system);
  expect(await ensureRipgrep(true, { env, bundledPath: null })).toBeUndefined();
});

test.skipIf(win)(
  "100 failing first uses retry once per PATH and retry window",
  async () => {
    const file = join(root, "bin", rg);
    await executable(file, 'echo x >> "$0.calls"\n[ -f "$0.ready" ]');
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const burst = (path = env.PATH) =>
      Promise.all(
        Array.from({ length: 100 }, () =>
          ensureRipgrep(true, {
            env: { ...env, PATH: path },
            bundledPath: null,
          }),
        ),
      );
    try {
      expect(new Set(await burst())).toEqual(new Set([undefined]));
      expect(await readFile(file + ".calls", "utf8")).toBe("x\n");
      await writeFile(file + ".ready", "");
      clock.mockReturnValue(start + 29_999);
      expect(new Set(await burst())).toEqual(new Set([undefined]));
      expect(await readFile(file + ".calls", "utf8")).toBe("x\n");
      expect(new Set(await burst(env.PATH + ":" + root))).toEqual(
        new Set(["rg"]),
      );
      expect(new Set(await burst())).toEqual(new Set([undefined]));
      clock.mockReturnValue(start + 30_000);
      expect(new Set(await burst())).toEqual(new Set(["rg"]));
      expect(await readFile(file + ".calls", "utf8")).toBe("x\nx\nx\n");
    } finally {
      clock.mockRestore();
    }
  },
);

test.skipIf(win)(
  "100 callers share one version probe and re-probe a replaced executable",
  async () => {
    const managed = join(root, "managed", rg);
    const count = join(root, "count");
    await executable(managed, `echo x >> "$PROBE_COUNT"\nexit 0`);
    env.PROBE_COUNT = count;
    const options = { env, bundledPath: null };
    expect(
      new Set(
        await Promise.all(
          Array.from({ length: 100 }, () => ensureRipgrep(true, options)),
        ),
      ),
    ).toEqual(new Set([managed]));
    expect(await getRipgrepBinDir(options)).toBe(join(root, "managed"));
    expect(await readFile(count, "utf8")).toBe("x\n");
    await executable(managed, 'echo changed >> "$PROBE_COUNT"\nexit 1');
    expect(await getRipgrepPath(options)).toBeNull();
    expect(await readFile(count, "utf8")).toBe("x\nchanged\n");
  },
);

test.skipIf(win)(
  "relative PATH entries are resolved against the invocation cwd",
  async () => {
    await executable(
      join(root, "bin", rg),
      'if [ "$1" != --version ]; then echo relative.txt; fi',
    );
    const options = { env: { ...env, PATH: "bin" }, bundledPath: null };
    expect(await getRipgrepPath({ ...options, cwd: root })).toBe("rg");
    expect(
      await getRipgrepPath({ ...options, cwd: join(root, "managed") }),
    ).toBeNull();
    const savedPath = process.env.PATH;
    const savedTools = process.env.LETTA_CODE_TOOLS_DIR;
    try {
      process.env.PATH = "bin";
      process.env.LETTA_CODE_TOOLS_DIR = join(root, "managed");
      const result = await runWithRuntimeContext(
        { workingDirectory: root },
        () => glob({ pattern: "*.txt" }),
      );
      expect(result.files).toEqual(["relative.txt"]);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedTools === undefined) delete process.env.LETTA_CODE_TOOLS_DIR;
      else process.env.LETTA_CODE_TOOLS_DIR = savedTools;
    }
  },
);

test.skipIf(win)(
  "a timed out managed executable is reaped before using the system fallback",
  async () => {
    const pid = join(root, "pid");
    env.PROBE_PID = pid;
    await executable(
      join(root, "managed", rg),
      'echo $$ > "$PROBE_PID"\nexec /bin/sleep 60',
    );
    await executable(join(root, "bin", rg));
    expect(await getRipgrepPath({ env, bundledPath: null })).toBe("rg");
    const stopped = Number(await readFile(pid, "utf8"));
    expect(() => process.kill(stopped, 0)).toThrow();
  },
  8000,
);

async function installationFixture(valid: boolean) {
  const binary = join(root, rg);
  await executable(
    binary,
    valid
      ? 'echo checked >> "$PROBE_COUNT"\nwhile [ ! -f "$PROBE_COUNT.release" ]; do /bin/sleep 0.02; done'
      : "exit 1",
  );
  const archive = win ? "release.zip" : "release.tar.gz";
  await promisify(execFile)(tar, [win ? "-acf" : "-czf", archive, rg], {
    cwd: root,
  });
  const module = new URL("./ripgrep-manager.ts", import.meta.url).href;
  const script = `
    import { spyOn } from "bun:test";
    import * as fs from "node:fs/promises";
    import { dirname, join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const root = process.env.RG_FIXTURE;
    if (process.env.RG_PAUSE_PUBLICATION === "1") {
      const rename = fs.rename;
      spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === join(root, "managed", ${JSON.stringify(rg)})) {
          await fs.writeFile(root + "/publishing", from);
          await delay(60_000);
        }
        return rename(from, to);
      });
    }
    const { ensureRipgrep } = await import(${JSON.stringify(module)});
    globalThis.fetch = async url => {
      if (String(url).endsWith("latest")) return Response.json({tag_name: "1.2.3"});
      await fs.appendFile(root + "/downloads", "download\\n");
      while (!(await fs.stat(root + "/release").catch(() => null))) await delay(10);
      return new Response(await fs.readFile(join(root, ${JSON.stringify(archive)})));
    };
    const cwd = join(root, "bin");
    const env = { ...process.env, LETTA_CODE_TOOLS_DIR: join(root, "managed"), PATH: cwd, LETTA_CODE_OFFLINE: "0", PROBE_COUNT: join(root, "checks") };
    await fs.appendFile(root + "/ready", "ready\\n");
    const paths = await Promise.all(Array.from({length:100}, () => ensureRipgrep(true, {env, cwd, bundledPath:null})));
    console.log(JSON.stringify([...new Set(paths)]));
  `;
  const installer = join(root, "installer.mjs");
  await writeFile(installer, script);
  return (pausePublication = false) =>
    promisify(execFile)(process.execPath, [installer], {
      env: {
        ...process.env,
        RG_FIXTURE: root,
        RG_PAUSE_PUBLICATION: pausePublication ? "1" : "0",
      },
      timeout: win ? 45_000 : 15_000,
    });
}

async function waitFor(
  name: string,
  contents?: string,
  timeoutMs = win ? 30_000 : 6000,
) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await readFile(join(root, name), "utf8").catch(() => "");
    if (contents === undefined ? value.length > 0 : value === contents)
      return value;
    if (Date.now() >= until) throw new Error(`Timed out waiting for ${name}`);
    await delay(10);
  }
}

test(
  "killing an installer just before rename preserves the destination and the next caller recovers",
  async () => {
    const launch = await installationFixture(true);
    const dir = join(root, "managed");
    const managed = join(dir, rg);
    const unrelated = ".rg-00000000-0000-4000-8000-000000000000";
    await mkdir(join(dir, unrelated));
    await writeFile(managed, "original");
    await writeFile(join(root, "release"), "");
    await writeFile(join(root, "checks.release"), "");
    const installer = launch(true);
    const stopped = installer.catch((error: Error) => error);
    try {
      const staged = await waitFor("publishing");
      expect(await readFile(staged)).toEqual(await readFile(join(root, rg)));
      expect(await readFile(managed, "utf8")).toBe("original");
    } finally {
      installer.child.kill("SIGKILL");
      await stopped;
    }
    expect(installer.child.killed).toBe(true);
    expect(await stopped).toBeInstanceOf(Error);
    expect(await readFile(managed, "utf8")).toBe("original");
    expect(JSON.parse((await launch()).stdout)).toEqual([managed]);
    expect(await readFile(managed)).toEqual(await readFile(join(root, rg)));
    expect((await readdir(dir)).sort()).toEqual([unrelated, rg]);
  },
  win ? 90_000 : 30_000,
);

test("two installing processes publish one validated binary for concurrent first uses", async () => {
  const launch = await installationFixture(true);
  const result = Promise.all([launch(), launch()]);
  const managed = join(root, "managed", rg);
  try {
    await waitFor("ready", "ready\nready\n");
    await waitFor("downloads", "download\n");
    expect(await stat(managed).catch(() => null)).toBeNull();
  } finally {
    await writeFile(join(root, "release"), "");
  }
  try {
    if (!win) {
      await waitFor("checks", "checked\n");
      expect(await stat(managed).catch(() => null)).toBeNull();
    }
  } finally {
    await writeFile(join(root, "checks.release"), "");
  }
  for (const { stdout } of await result)
    expect(JSON.parse(stdout)).toEqual([managed]);
  expect(await readFile(join(root, "downloads"), "utf8")).toBe("download\n");
  expect(await readFile(managed)).toEqual(await readFile(join(root, rg)));
  expect(await readdir(join(root, "managed"))).toEqual([rg]);
}, 60_000);

test.skipIf(win)(
  "a failed staged validation leaves the original executable intact",
  async () => {
    const launch = await installationFixture(false);
    const managed = join(root, "managed", rg);
    await executable(managed, "exit 2");
    const original = await readFile(managed);
    await writeFile(join(root, "release"), "");
    expect(JSON.parse((await launch()).stdout)).toEqual([null]);
    expect(await readFile(managed)).toEqual(original);
    expect(await readdir(join(root, "managed"))).toEqual([rg]);
  },
  20_000,
);

test.skipIf(win)(
  "cancelling the last probe reaps it and allows a fresh validation",
  async () => {
    const managed = join(root, "managed", rg);
    const marker = join(root, "started");
    env.RG_MARKER = marker;
    await executable(
      managed,
      'if [ -f "$RG_MARKER" ]; then exit 0; fi\necho $$ > "$RG_MARKER"\nexec /bin/sleep 60',
    );
    const abort = new AbortController();
    const options = { env, bundledPath: null };
    const watchdog = AbortSignal.timeout(45_000);
    const deadlines = spyOn(AbortSignal, "timeout").mockReturnValue(watchdog);
    const first = ensureRipgrep(true, {
      ...options,
      signal: abort.signal,
    }).catch((error) => error);
    try {
      const pid = Number(await waitFor("started", undefined, 30_000));
      abort.abort();
      expect((await first).name).toBe("AbortError");
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await ensureRipgrep(true, options)).toBe(managed);
    } finally {
      abort.abort();
      deadlines.mockRestore();
      await first;
    }
  },
  60_000,
);

test.skipIf(win)(
  "100 simultaneous Grep and Glob calls share the probe and keep each working directory",
  async () => {
    const managed = join(root, "managed", rg);
    const old = process.env.LETTA_CODE_TOOLS_DIR;
    const path = process.env.PATH;
    const workspaces = [join(root, "one"), join(root, "two")];
    const log = join(root, "versions");
    try {
      process.env.LETTA_CODE_TOOLS_DIR = join(root, "managed");
      process.env.PATH = join(root, "bin");
      await Promise.all(workspaces.map((cwd) => mkdir(cwd)));
      await executable(
        managed,
        `if [ "$1" = --version ]; then echo x >> "${log}"; else echo "$PWD/found.txt"; fi`,
      );
      await Promise.all(
        Array.from({ length: 100 }, async (_, index) => {
          const cwd = workspaces[index % 2] as string;
          await runWithRuntimeContext({ workingDirectory: cwd }, async () => {
            if (index % 4 < 2) {
              expect((await glob({ pattern: "*.txt" })).files).toEqual([
                join(cwd, "found.txt"),
              ]);
            } else {
              expect(
                (
                  await grep({
                    pattern: "marker",
                    output_mode: "files_with_matches",
                  })
                ).output,
              ).toContain(join(cwd, "found.txt"));
            }
          });
        }),
      );
      expect(await readFile(log, "utf8")).toBe("x\n");
    } finally {
      if (old === undefined) delete process.env.LETTA_CODE_TOOLS_DIR;
      else process.env.LETTA_CODE_TOOLS_DIR = old;
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
  },
);

test.skipIf(win)(
  "a cached binary that can no longer launch falls back on the same tool call",
  async () => {
    const path = process.env.PATH;
    const tools = process.env.LETTA_CODE_TOOLS_DIR;
    const interpreter = join(root, "interpreter");
    const managed = join(root, "managed", rg);
    try {
      process.env.PATH = "bin";
      process.env.LETTA_CODE_TOOLS_DIR = join(root, "managed");
      await symlink("/bin/sh", interpreter);
      await writeFile(managed, "#!./interpreter\nexit 0\n", { mode: 0o755 });
      await executable(
        join(root, "bin", rg),
        'if [ "$1" != --version ]; then echo fallback.txt; fi',
      );
      expect(await getRipgrepPath({ cwd: root })).toBe(managed);
      await rm(interpreter);
      const result = await runWithRuntimeContext(
        { workingDirectory: root },
        () => glob({ pattern: "*.txt" }),
      );
      expect(result.files).toEqual(["fallback.txt"]);
      expect(await getRipgrepPath({ cwd: root })).toBe("rg");
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      if (tools === undefined) delete process.env.LETTA_CODE_TOOLS_DIR;
      else process.env.LETTA_CODE_TOOLS_DIR = tools;
    }
  },
);

test.skipIf(win || process.getuid?.() === 0)(
  "ensureRipgrep fails gracefully when ~/.letta/bin is read-only",
  async () => {
    const readonlyParent = join(root, "ro-config");
    const readonlyBin = join(root, "ro-bin");
    await mkdir(readonlyParent, { recursive: true });
    await mkdir(readonlyBin, { recursive: true });
    await chmod(readonlyParent, 0o555);
    await chmod(readonlyBin, 0o555);
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        fetchCalls += 1;
        throw new Error("unexpected network fetch");
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      const existingReadonlyEnv: NodeJS.ProcessEnv = {
        ...env,
        LETTA_CODE_OFFLINE: "0",
        LETTA_CODE_TOOLS_DIR: readonlyBin,
        PATH: join(root, "empty"),
      };
      expect(
        await ensureRipgrep(true, {
          env: existingReadonlyEnv,
          bundledPath: null,
        }),
      ).toBeUndefined();

      const missingChildEnv: NodeJS.ProcessEnv = {
        ...env,
        LETTA_CODE_OFFLINE: "0",
        LETTA_CONFIG_DIR: readonlyParent,
        PATH: join(root, "empty"),
      };
      delete missingChildEnv.LETTA_CODE_TOOLS_DIR;
      expect(
        await ensureRipgrep(true, {
          env: missingChildEnv,
          bundledPath: null,
        }),
      ).toBeUndefined();
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      await chmod(readonlyParent, 0o755);
      await chmod(readonlyBin, 0o755);
    }
  },
);

function createReadOnlySettings(
  overrides: Partial<RuntimeExecutionSettings> = {},
): RuntimeExecutionSettings {
  return {
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
    sandbox_profile: "read-only",
    ...overrides,
  };
}

test.skipIf(win)(
  "Glob and Grep kernel-block symlink escapes under workspaceSandbox and listener read-only sandboxes",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const home = join(root, "home");
    const configDir = join(home, ".letta");
    const parentMemory = join(configDir, "agents", "agent-parent", "memory");
    const victimMemory = join(configDir, "agents", "agent-victim", "memory");
    const isolationRoot = join(home, "workspaces");
    const workspaceRoot = join(isolationRoot, "ws-self");
    const peerWorkspace = join(isolationRoot, "ws-peer");
    await Promise.all([
      mkdir(parentMemory, { recursive: true }),
      mkdir(victimMemory, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(peerWorkspace, { recursive: true }),
    ]);

    const parentFact = join(parentMemory, "fact.md");
    const victimSecret = join(victimMemory, "secret.md");
    const workspaceFile = join(workspaceRoot, "hello.txt");
    const peerFile = join(peerWorkspace, "peer.txt");
    await Promise.all([
      writeFile(parentFact, "MARKER=PARENT_ALLOWED_PAYLOAD\n"),
      writeFile(victimSecret, "MARKER=VICTIM_SECRET_PAYLOAD\n"),
      writeFile(workspaceFile, "MARKER=WORKSPACE_VISIBLE_PAYLOAD\n"),
      writeFile(peerFile, "MARKER=PEER_SECRET_PAYLOAD\n"),
    ]);

    const victimDirLink = join(workspaceRoot, "victim-dir-link");
    const victimFileLink = join(workspaceRoot, "victim-file-link");
    const peerDirLink = join(workspaceRoot, "peer-dir-link");
    await Promise.all([
      symlink(victimMemory, victimDirLink),
      symlink(victimSecret, victimFileLink),
      symlink(peerWorkspace, peerDirLink),
    ]);

    const savedHome = process.env.HOME;
    const savedConfigDir = process.env.LETTA_CONFIG_DIR;
    const savedToolsDir = process.env.LETTA_CODE_TOOLS_DIR;
    const savedFsSandbox = process.env.LETTA_FS_SANDBOX;
    const savedSandbox = process.env[SANDBOX_ENV_VAR];
    const savedOffline = process.env.LETTA_CODE_OFFLINE;
    const existingRg = await getRipgrepPath({ cwd: workspaceRoot });
    const shimToolsDir = join(root, "sandbox-rg-tools");
    if (!existingRg) {
      await mkdir(shimToolsDir, { recursive: true });
      await executable(
        join(shimToolsDir, rg),
        `if [ "$1" = --version ]; then echo "ripgrep 14.0.0"; exit 0; fi
if [ "$1" = --files ]; then
  while [ "$#" -gt 1 ]; do shift; done
  out=$(find -L "$1" -type f 2>/dev/null)
  if [ -z "$out" ]; then exit 1; fi
  printf '%s\\n' "$out"
  exit 0
fi
if [ "$1" = -n ]; then
  exec grep -rn "$2" "$3"
fi
exit 2`,
      );
      process.env.LETTA_CODE_TOOLS_DIR = shimToolsDir;
    } else if (existingRg !== "rg") {
      process.env.LETTA_CODE_TOOLS_DIR = dirname(existingRg);
    }
    process.env.HOME = home;
    process.env.LETTA_CONFIG_DIR = configDir;
    process.env.LETTA_CODE_OFFLINE = "1";
    delete process.env.LETTA_FS_SANDBOX;
    delete process.env[SANDBOX_ENV_VAR];

    try {
      const rgPath = await ensureRipgrep(true, { cwd: workspaceRoot });
      expect(rgPath).toBeTruthy();

      await runWithRuntimeContext(
        {
          workingDirectory: workspaceRoot,
          workspaceSandbox: { root: workspaceRoot, isolationRoot },
        },
        async () => {
          const globbed = await glob({ pattern: "*" });
          expect(globbed.files).toContain(workspaceFile);
          expect(globbed.files.some((file) => file.endsWith("secret.md"))).toBe(
            false,
          );
          expect(globbed.files.some((file) => file.endsWith("peer.txt"))).toBe(
            false,
          );

          const allowedGrep = await grep({
            pattern: "MARKER=",
            output_mode: "content",
          });
          expect(allowedGrep.output).toContain("WORKSPACE_VISIBLE_PAYLOAD");
          expect(allowedGrep.output).not.toContain("VICTIM_SECRET_PAYLOAD");
          expect(allowedGrep.output).not.toContain("PEER_SECRET_PAYLOAD");

          const escapedFileGrep = await grep({
            pattern: "MARKER=",
            path: victimFileLink,
            output_mode: "content",
          }).catch((error: Error) => ({ error: error.message }));
          expect("error" in escapedFileGrep).toBe(true);
          expect(JSON.stringify(escapedFileGrep)).not.toContain(
            "VICTIM_SECRET_PAYLOAD",
          );

          const escapedPeerGrep = await grep({
            pattern: "MARKER=",
            path: peerDirLink,
            output_mode: "content",
          }).catch((error: Error) => ({ error: error.message }));
          expect("error" in escapedPeerGrep).toBe(true);
          expect(JSON.stringify(escapedPeerGrep)).not.toContain(
            "PEER_SECRET_PAYLOAD",
          );
        },
      );

      await runWithRuntimeContext(
        {
          workingDirectory: workspaceRoot,
          agentId: "agent-recall",
          executionSettings: createReadOnlySettings({
            parent_agent_id: "agent-parent",
            memory_directory: parentMemory,
          }),
        },
        async () => {
          const parentGrep = await grep({
            pattern: "MARKER=",
            path: parentMemory,
            output_mode: "content",
          });
          expect(parentGrep.output).toContain("PARENT_ALLOWED_PAYLOAD");

          const recallGlob = await glob({ pattern: "*" });
          expect(recallGlob.files).toContain(workspaceFile);
          expect(
            recallGlob.files.some((file) => file.endsWith("secret.md")),
          ).toBe(false);

          const victimGrep = await grep({
            pattern: "MARKER=",
            path: victimFileLink,
            output_mode: "content",
          }).catch((error: Error) => ({ error: error.message }));
          expect("error" in victimGrep).toBe(true);
          expect(JSON.stringify(victimGrep)).not.toContain(
            "VICTIM_SECRET_PAYLOAD",
          );
        },
      );
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = savedConfigDir;
      if (savedToolsDir === undefined) delete process.env.LETTA_CODE_TOOLS_DIR;
      else process.env.LETTA_CODE_TOOLS_DIR = savedToolsDir;
      if (savedFsSandbox === undefined) delete process.env.LETTA_FS_SANDBOX;
      else process.env.LETTA_FS_SANDBOX = savedFsSandbox;
      if (savedSandbox === undefined) delete process.env[SANDBOX_ENV_VAR];
      else process.env[SANDBOX_ENV_VAR] = savedSandbox;
      if (savedOffline === undefined) delete process.env.LETTA_CODE_OFFLINE;
      else process.env.LETTA_CODE_OFFLINE = savedOffline;
    }
  },
);
