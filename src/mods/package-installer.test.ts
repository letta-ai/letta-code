import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  __testOverrideNpmManagedModPackageInstaller,
  installGitManagedModPackage,
  installLocalManagedModPackage,
  installNpmManagedModPackage,
  parseGitManagedModPackageInstallSpecifier,
  updateGitManagedModPackage,
} from "@/mods/package-installer";

const tempRoots: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "letta-package-installer-"));
  tempRoots.push(dir);
  return dir;
}

function writeLocalPackage(params: {
  capabilities?: string[];
  entries?: string[];
  name?: string;
  packageRoot: string;
  version?: string;
  writeEntries?: boolean;
}): void {
  const entries = params.entries ?? ["mods/index.ts"];
  mkdirSync(params.packageRoot, { recursive: true });
  if (params.writeEntries !== false) {
    for (const entry of entries) {
      const entryPath = path.join(params.packageRoot, ...entry.split("/"));
      mkdirSync(path.dirname(entryPath), { recursive: true });
      writeFileSync(
        entryPath,
        `export const value = ${JSON.stringify(entry)};\n`,
      );
    }
  }
  writeFileSync(
    path.join(params.packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: params.name ?? "@caren/my-mod",
        version: params.version ?? "0.1.0",
        letta: {
          manifestVersion: 1,
          mods: entries,
          ...(params.capabilities ? { capabilities: params.capabilities } : {}),
        },
      },
      null,
      2,
    )}\n`,
  );
}

function writeInstalledNpmPackage(params: {
  capabilities?: string[];
  cwd: string;
  entries?: string[];
  includeDependency?: boolean;
  name?: string;
  repository?: unknown;
  version?: string;
  withManifest?: boolean;
}): void {
  const packageName = params.name ?? "@caren/my-mod";
  const packageRoot = path.join(
    params.cwd,
    "node_modules",
    ...packageName.split("/"),
  );
  writeLocalPackage({
    capabilities: params.capabilities,
    entries: params.entries,
    name: packageName,
    packageRoot,
    version: params.version,
  });
  if (params.withManifest === false) {
    writeFileSync(
      path.join(packageRoot, "package.json"),
      `${JSON.stringify(
        {
          name: packageName,
          version: params.version ?? "0.1.0",
          ...(params.repository ? { repository: params.repository } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (params.repository) {
    const packageJson = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    packageJson.repository = params.repository;
    writeFileSync(
      path.join(packageRoot, "package.json"),
      `${JSON.stringify(packageJson, null, 2)}\n`,
    );
  }
  if (params.includeDependency) {
    const dependencyRoot = path.join(params.cwd, "node_modules", "left-pad");
    mkdirSync(dependencyRoot, { recursive: true });
    writeFileSync(
      path.join(dependencyRoot, "package.json"),
      `${JSON.stringify({ name: "left-pad", version: "1.0.0" })}\n`,
    );
    writeFileSync(
      path.join(dependencyRoot, "index.js"),
      "export default 'dep';\n",
    );
    const binRoot = path.join(params.cwd, "node_modules", ".bin");
    mkdirSync(binRoot, { recursive: true });
    writeFileSync(path.join(binRoot, "left-pad"), "ignored\n");
    const nestedDependencyRoot = path.join(
      packageRoot,
      "node_modules",
      "nested-dep",
    );
    mkdirSync(nestedDependencyRoot, { recursive: true });
    writeFileSync(
      path.join(nestedDependencyRoot, "package.json"),
      `${JSON.stringify({ name: "nested-dep", version: "1.0.0" })}\n`,
    );
    writeFileSync(
      path.join(nestedDependencyRoot, "index.js"),
      "export default 'nested';\n",
    );
  }
}

function writeCompatibilityGitPackage(params: {
  dependencies?: Record<string, string>;
  packageRoot: string;
  version?: string;
}): void {
  mkdirSync(path.join(params.packageRoot, "src"), { recursive: true });
  writeFileSync(path.join(params.packageRoot, "src", "mod.ts"), "export {};\n");
  writeFileSync(
    path.join(params.packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "git-mod",
        version: params.version ?? "0.1.0",
        ...(params.dependencies ? { dependencies: params.dependencies } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

function createChildProcess(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  return child;
}

function readRegistry(modsRoot: string): {
  packages: Array<Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(path.join(modsRoot, "packages.json"), "utf8"));
}

afterEach(() => {
  __testOverrideNpmManagedModPackageInstaller({});
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("local managed mod package installer", () => {
  test("rejects git refs that start with a dash (option injection)", () => {
    expect(() =>
      parseGitManagedModPackageInstallSpecifier(
        "https://github.com/caren/my-mod@--orphan=evil",
      ),
    ).toThrow("Invalid git ref");
    expect(() =>
      parseGitManagedModPackageInstallSpecifier(
        "https://github.com/caren/my-mod@-f",
      ),
    ).toThrow("Invalid git ref");
    expect(() =>
      parseGitManagedModPackageInstallSpecifier(
        "git:github.com/caren/my-mod@-B",
      ),
    ).toThrow("Invalid git ref");
    expect(() =>
      parseGitManagedModPackageInstallSpecifier(
        "ssh://git@github.com/caren/my-mod.git@--upload-pack=evil",
      ),
    ).toThrow("Invalid git ref");
  });

  test("first install removes copied package root when registry write fails", () => {
    if (process.platform === "win32") return;
    const root = createTempDir();
    const packageRoot = path.join(root, "source");
    const modsRoot = path.join(root, "mods");
    mkdirSync(modsRoot, { recursive: true });
    writeFileSync(
      path.join(modsRoot, "packages.json"),
      '{\n  "packages": []\n}\n',
    );
    writeLocalPackage({ packageRoot });
    const registryPath = path.join(modsRoot, "packages.json");
    chmodSync(registryPath, 0o444);

    try {
      expect(() =>
        installLocalManagedModPackage({
          modsRoot,
          packageDirectory: packageRoot,
        }),
      ).toThrow();
    } finally {
      chmodSync(registryPath, 0o644);
    }
    expect(
      existsSync(path.join(modsRoot, "packages", "npm", "@caren", "my-mod")),
    ).toBe(false);
    expect(readFileSync(registryPath, "utf8")).toBe('{\n  "packages": []\n}\n');
  });

  test("reinstall restores existing package root when registry write fails", () => {
    if (process.platform === "win32") return;
    const root = createTempDir();
    const packageRoot = path.join(root, "source");
    const modsRoot = path.join(root, "mods");
    writeLocalPackage({ packageRoot });
    const first = installLocalManagedModPackage({
      modsRoot,
      packageDirectory: packageRoot,
    });
    rmSync(path.join(packageRoot, "mods", "index.ts"));
    writeLocalPackage({
      entries: ["mods/next.ts"],
      packageRoot,
      version: "0.2.0",
    });
    const registryPath = path.join(modsRoot, "packages.json");
    chmodSync(registryPath, 0o444);

    try {
      expect(() =>
        installLocalManagedModPackage({
          modsRoot,
          packageDirectory: packageRoot,
        }),
      ).toThrow();
    } finally {
      chmodSync(registryPath, 0o644);
    }
    expect(existsSync(path.join(first.root, "mods", "index.ts"))).toBe(true);
    expect(existsSync(path.join(first.root, "mods", "next.ts"))).toBe(false);
    expect(readRegistry(modsRoot).packages).toEqual([
      {
        source: "npm:@caren/my-mod",
        version: "0.1.0",
        enabled: true,
        root: "packages/npm/@caren/my-mod",
        entries: ["mods/index.ts"],
      },
    ]);
  });

  test("malformed registry fails before copying", () => {
    const root = createTempDir();
    const packageRoot = path.join(root, "source");
    const modsRoot = path.join(root, "mods");
    mkdirSync(modsRoot, { recursive: true });
    writeFileSync(path.join(modsRoot, "packages.json"), "{\n");
    writeLocalPackage({ packageRoot });

    expect(() =>
      installLocalManagedModPackage({
        modsRoot,
        packageDirectory: packageRoot,
      }),
    ).toThrow();
    expect(readFileSync(path.join(modsRoot, "packages.json"), "utf8")).toBe(
      "{\n",
    );
    expect(
      existsSync(path.join(modsRoot, "packages", "npm", "@caren", "my-mod")),
    ).toBe(false);
  });

  test("source inside managed packages directory is rejected", () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    const packageRoot = path.join(
      modsRoot,
      "packages",
      "npm",
      "@caren",
      "my-mod",
    );
    writeLocalPackage({ packageRoot });

    expect(() =>
      installLocalManagedModPackage({
        modsRoot,
        packageDirectory: packageRoot,
      }),
    ).toThrow(
      "Cannot install a package from inside the managed packages directory",
    );
  });

  test("destination inside source package directory is rejected", () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    writeLocalPackage({ packageRoot: modsRoot });

    expect(() =>
      installLocalManagedModPackage({
        modsRoot,
        packageDirectory: modsRoot,
      }),
    ).toThrow("Cannot install a package into one of its own subdirectories");
  });

  test("symlinks in source packages are rejected", () => {
    if (process.platform === "win32") return;
    const root = createTempDir();
    const packageRoot = path.join(root, "source");
    const modsRoot = path.join(root, "mods");
    writeLocalPackage({ packageRoot });
    symlinkSync(
      path.join(packageRoot, "mods", "index.ts"),
      path.join(packageRoot, "linked.ts"),
    );

    expect(() =>
      installLocalManagedModPackage({
        modsRoot,
        packageDirectory: packageRoot,
      }),
    ).toThrow("Package contains unsupported symlink");
    expect(
      existsSync(path.join(modsRoot, "packages", "npm", "@caren", "my-mod")),
    ).toBe(false);
  });

  test("installs an npm package with safe npm flags", async () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    const spawnCalls: Array<{ args: string[]; cmd: string; cwd?: string }> = [];
    __testOverrideNpmManagedModPackageInstaller({
      platform: "linux",
      spawnImpl: (cmd, args, options) => {
        spawnCalls.push({ args, cmd, cwd: options.cwd?.toString() });
        if (!options.cwd) throw new Error("expected cwd");
        writeInstalledNpmPackage({
          capabilities: ["commands"],
          cwd: options.cwd.toString(),
          includeDependency: true,
          repository: { url: "https://github.com/caren/my-mod.git" },
          version: "0.2.0",
        });
        const child = createChildProcess();
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    });

    const result = await installNpmManagedModPackage({
      modsRoot,
      specifier: "npm:@caren/my-mod",
    });

    expect(spawnCalls).toEqual([
      {
        cmd: "npm",
        args: [
          "install",
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          "--package-lock=false",
          "--no-save",
          "@caren/my-mod",
        ],
        cwd: expect.any(String),
      },
    ]);
    expect(result).toMatchObject({
      capabilities: ["commands"],
      repository: "https://github.com/caren/my-mod.git",
      source: "npm:@caren/my-mod",
      version: "0.2.0",
    });
    expect(existsSync(path.join(result.root, "mods", "index.ts"))).toBe(true);
    expect(
      existsSync(
        path.join(result.root, "node_modules", "left-pad", "index.js"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(result.root, "node_modules", "nested-dep", "index.js"),
      ),
    ).toBe(true);
    expect(existsSync(path.join(result.root, "node_modules", ".bin"))).toBe(
      false,
    );
    expect(
      existsSync(path.join(result.root, "node_modules", "@caren", "my-mod")),
    ).toBe(false);
    expect(readRegistry(modsRoot).packages).toEqual([
      {
        source: "npm:@caren/my-mod",
        version: "0.2.0",
        enabled: true,
        root: "packages/npm/@caren/my-mod",
        entries: ["mods/index.ts"],
      },
    ]);
  });

  test("update git package preserves disabled state", async () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    let cloneCount = 0;
    __testOverrideNpmManagedModPackageInstaller({
      gitSpawnImpl: (_cmd, args) => {
        if (args[0] === "clone") {
          cloneCount++;
          writeLocalPackage({
            name: "git-mod",
            packageRoot: String(args.at(-1)),
            version: cloneCount === 1 ? "0.1.0" : "0.2.0",
          });
        }
        const child = createChildProcess();
        queueMicrotask(() => {
          if (args[0] === "rev-parse") child.stdout?.emit("data", "abc123\n");
          child.emit("exit", 0);
        });
        return child;
      },
    });

    await installGitManagedModPackage({
      modsRoot,
      specifier: "https://github.com/caren/git-mod",
    });
    const registry = readRegistry(modsRoot);
    registry.packages[0] = { ...registry.packages[0], enabled: false };
    writeFileSync(
      path.join(modsRoot, "packages.json"),
      `${JSON.stringify(registry, null, 2)}\n`,
    );

    const result = await updateGitManagedModPackage({
      modsRoot,
      specifier: "https://github.com/caren/git-mod",
    });

    expect(result.enabled).toBe(false);
    expect(readRegistry(modsRoot).packages[0]?.enabled).toBe(false);
    expect(readRegistry(modsRoot).packages[0]?.version).toBe("0.2.0");
  });

  test("GitHub package install runs safe dependency install", async () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    const npmCalls: Array<{ args: string[]; cmd: string; cwd?: string }> = [];
    __testOverrideNpmManagedModPackageInstaller({
      platform: "linux",
      gitSpawnImpl: (_cmd, args) => {
        if (args[0] === "clone") {
          writeCompatibilityGitPackage({
            dependencies: { "left-pad": "1.0.0" },
            packageRoot: String(args.at(-1)),
          });
        }
        const child = createChildProcess();
        queueMicrotask(() => {
          if (args[0] === "rev-parse") child.stdout?.emit("data", "abc123\n");
          child.emit("exit", 0);
        });
        return child;
      },
      spawnImpl: (cmd, args, options) => {
        npmCalls.push({ args, cmd, cwd: options.cwd?.toString() });
        if (!options.cwd) throw new Error("expected cwd");
        const dependencyRoot = path.join(
          options.cwd.toString(),
          "node_modules",
          "left-pad",
        );
        mkdirSync(dependencyRoot, { recursive: true });
        writeFileSync(path.join(dependencyRoot, "index.js"), "export {};\n");
        const child = createChildProcess();
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    });

    const result = await installGitManagedModPackage({
      modsRoot,
      specifier: "https://github.com/caren/deps-mod@v1",
    });

    expect(npmCalls).toEqual([
      {
        cmd: "npm",
        args: [
          "install",
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          "--package-lock=false",
          "--no-save",
        ],
        cwd: expect.any(String),
      },
    ]);
    expect(
      existsSync(
        path.join(result.root, "node_modules", "left-pad", "index.js"),
      ),
    ).toBe(true);
  });

  test("git checkout uses -- separator to prevent option injection", async () => {
    const root = createTempDir();
    const modsRoot = path.join(root, "mods");
    const gitCalls: Array<{ args: string[]; cwd?: string }> = [];
    __testOverrideNpmManagedModPackageInstaller({
      gitSpawnImpl: (_cmd, args, options) => {
        gitCalls.push({ args, cwd: options.cwd?.toString() });
        if (args[0] === "clone") {
          writeLocalPackage({
            capabilities: ["commands"],
            name: "git-mod",
            packageRoot: String(args.at(-1)),
          });
        }
        const child = createChildProcess();
        queueMicrotask(() => {
          if (args[0] === "rev-parse") {
            child.stdout?.emit("data", "abc123\n");
          }
          child.emit("exit", 0);
        });
        return child;
      },
    });

    await installGitManagedModPackage({
      modsRoot,
      specifier: "https://github.com/caren/git-mod@v1.2.3",
    });

    expect(gitCalls.map((call) => call.args)).toEqual([
      ["clone", "https://github.com/caren/git-mod.git", expect.any(String)],
      ["checkout", "--", "v1.2.3"],
      ["rev-parse", "--short", "HEAD"],
    ]);
  });
});
