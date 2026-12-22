import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TEST_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 15_000;

const repoRoot = process.cwd();
const addPermissionScript = join(
  repoRoot,
  "src",
  "skills",
  "builtin",
  "letta",
  "self-configuration",
  "scripts",
  "add_permission.py",
);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function runAddPermission(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  delete childEnv.HOME;
  delete childEnv.USERPROFILE;
  delete childEnv.HOMEDRIVE;
  delete childEnv.HOMEPATH;
  delete childEnv.LETTA_CONFIG_DIR;
  Object.assign(childEnv, env);
  if (env.HOME !== undefined && env.USERPROFILE === undefined) {
    childEnv.USERPROFILE = env.HOME;
  }

  const proc = Bun.spawn({
    cmd: ["python3", addPermissionScript, ...args],
    cwd: repoRoot,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
  }
});

test(
  "add_permission refuses user-scope writes without confirmation",
  async () => {
    const root = makeTempDir("self-config-add-permission-user-");
    const homeDir = join(root, "home");
    const settingsPath = join(homeDir, ".letta", "settings.json");
    writeJson(settingsPath, { permissions: { allow: [] } });
    const before = readFileSync(settingsPath, "utf8");

    const result = await runAddPermission(
      ["--rule", "Bash(git status:*)", "--type", "allow", "--scope", "user"],
      { HOME: homeDir },
    );

    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--confirm-user-scope");
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  },
  TEST_TIMEOUT_MS,
);

test(
  "add_permission preserves malformed JSON byte-for-byte",
  async () => {
    const root = makeTempDir("self-config-add-permission-malformed-");
    const cwd = join(root, "project");
    const settingsPath = join(cwd, ".letta", "settings.json");
    const malformed = '{"permissions": {"allow": [}\n';
    mkdirSync(join(cwd, ".letta"), { recursive: true });
    writeFileSync(settingsPath, malformed, "utf8");

    const result = await runAddPermission([
      "--rule",
      "Read(src/**)",
      "--type",
      "allow",
      "--scope",
      "project",
      "--cwd",
      cwd,
    ]);

    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Malformed JSON");
    expect(readFileSync(settingsPath, "utf8")).toBe(malformed);
  },
  TEST_TIMEOUT_MS,
);

test(
  "add_permission isolates user writes under LETTA_CONFIG_DIR",
  async () => {
    const root = makeTempDir("self-config-add-permission-product-");
    const homeDir = join(root, "home");
    const configDir = join(homeDir, ".dream");
    const legacyPath = join(homeDir, ".letta", "settings.json");
    writeJson(legacyPath, { permissions: { allow: ["Bash(legacy:*)"] } });

    const result = await runAddPermission(
      [
        "--rule",
        "Bash(dream:*)",
        "--type",
        "allow",
        "--scope",
        "user",
        "--confirm-user-scope",
      ],
      { HOME: homeDir, LETTA_CONFIG_DIR: configDir },
    );

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(
      JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")),
    ).toEqual({ permissions: { allow: ["Bash(dream:*)"] } });
    expect(JSON.parse(readFileSync(legacyPath, "utf8"))).toEqual({
      permissions: { allow: ["Bash(legacy:*)"] },
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "add_permission rejects a relative LETTA_CONFIG_DIR",
  async () => {
    const root = makeTempDir("self-config-add-permission-relative-");

    const result = await runAddPermission(
      [
        "--rule",
        "Bash(dream:*)",
        "--type",
        "allow",
        "--scope",
        "user",
        "--confirm-user-scope",
      ],
      { HOME: root, LETTA_CONFIG_DIR: ".dream" },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("LETTA_CONFIG_DIR must be absolute");
  },
  TEST_TIMEOUT_MS,
);

test(
  "add_permission adds the exact local settings ignore rule only once",
  async () => {
    const cwd = makeTempDir("self-config-add-permission-ignore-");
    const gitignore = join(cwd, ".gitignore");
    const pattern = ".letta/settings.local.json";
    const original = `# café: ${pattern}\n${pattern}.bak`;
    writeFileSync(gitignore, original, "utf8");

    for (const rule of ["Read(src/**)", "Read(docs/**)"]) {
      const result = await runAddPermission(
        ["--rule", rule, "--type", "allow", "--scope", "local", "--cwd", cwd],
        { LC_ALL: "C", PYTHONCOERCECLOCALE: "0", PYTHONUTF8: "0" },
      );

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(readFileSync(gitignore, "utf8").split(/\r?\n/)).toEqual([
        ...original.split("\n"),
        pattern,
        "",
      ]);
    }
  },
  TEST_TIMEOUT_MS,
);
