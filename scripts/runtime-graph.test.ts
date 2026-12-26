import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectRuntimePackages, runtimeGraphDigest, verifyRuntimeGraph } from "./runtime-graph";

const integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;

function dependencyLock() {
  return {
    name: "@letta-ai/letta-code",
    version: "1.2.3",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "@letta-ai/letta-code",
        version: "1.2.3",
        dependencies: { dependency: "^4.0.0" },
        optionalDependencies: {},
      },
      "node_modules/dependency": {
        version: "4.5.6",
        resolved:
          "https://registry.npmjs.org/dependency/-/dependency-4.5.6.tgz",
        integrity,
        libc: ["musl", "glibc"],
      },
    },
  };
}

describe("runtime dependency graph protocol", () => {
  test("includes libc compatibility in the canonical digest", () => {
    const multiLibcLock = dependencyLock();
    const muslOnlyLock = dependencyLock();
    muslOnlyLock.packages["node_modules/dependency"].libc = ["musl"];

    expect(runtimeGraphDigest(multiLibcLock)).not.toBe(
      runtimeGraphDigest(muslOnlyLock),
    );
  });

  test("verifies the release manifest declaration and shrinkwrap root", () => {
    const lock = dependencyLock();
    const digest = runtimeGraphDigest(lock);

    expect(
      verifyRuntimeGraph(
        {
          name: "@letta-ai/letta-code",
          version: "1.2.3",
          dependencies: { dependency: "^4.0.0" },
          optionalDependencies: {},
          lettaRuntimeGraphProtocol: 1,
          lettaRuntimeGraphSha512: digest,
        },
        lock,
      ),
    ).toBe(digest);
  });

  test("rejects mutable or non-canonical dependency artifacts", () => {
    const lock = dependencyLock();
    lock.packages["node_modules/dependency"].resolved =
      "https://registry.example.test/dependency.tgz";

    expect(() => runtimeGraphDigest(lock)).toThrow(/not canonical/);
  });

  test("rejects paths nested under the runtime package", () => {
    const lock = dependencyLock();
    const location = `node_modules/${lock.name}/node_modules/dependency`;
    lock.packages = {
      ...lock.packages,
      [location]: lock.packages["node_modules/dependency"],
    };

    expect(() => runtimeGraphDigest(lock)).toThrow(
      /nested under the runtime package/,
    );
  });

  test("rejects a stale release declaration", () => {
    const lock = dependencyLock();

    expect(() =>
      verifyRuntimeGraph(
        {
          name: "@letta-ai/letta-code",
          version: "1.2.3",
          dependencies: { dependency: "^4.0.0" },
          optionalDependencies: {},
          lettaRuntimeGraphProtocol: 1,
          lettaRuntimeGraphSha512: `sha512-${Buffer.alloc(64).toString("base64")}`,
        },
        lock,
      ),
    ).toThrow(/declaration is stale/);
  });
});
describe("collectRuntimePackages", () => {
test("skips empty root key and exact runtime package entry", () => {
const reactEntry = { version: "18.3.1", integrity };
const collected = collectRuntimePackages({ "": { version: "1.0.0" }, "node_modules/@letta-ai/letta-code": { version: "1.2.3" }, "node_modules/react": reactEntry }, "@letta-ai/letta-code");
expect(collected).toEqual({ "node_modules/react": reactEntry });
});
test("rejects entries nested under the runtime package", () => {
expect(() => collectRuntimePackages({ "node_modules/@letta-ai/letta-code/node_modules/@pierre/diffs": { version: "1.0.0" } }, "@letta-ai/letta-code")).toThrow(/nested under the runtime package/);
});
test("preserves top-level and scoped dependencies", () => {
const reactEntry = { version: "18.3.1", integrity };
const scopedEntry = { version: "1.0.0", integrity };
const collected = collectRuntimePackages({ "node_modules/react": reactEntry, "node_modules/@pierre/diffs": scopedEntry }, "@letta-ai/letta-code");
expect(collected).toEqual({ "node_modules/react": reactEntry, "node_modules/@pierre/diffs": scopedEntry });
});
});


describe("packaged-shrinkwrap npm ci staging", () => {
  test(
    "relocates the shrinkwrap root and installs with npm ci",
    async () => {
      const manifest = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
      ) as {
        name: string;
        version: string;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const shrinkText = await readFile(
        new URL("../npm-shrinkwrap.json", import.meta.url),
        "utf8",
      );
      const shrink = JSON.parse(shrinkText) as {
        name?: string;
        version?: string;
        lockfileVersion?: number;
        packages: Record<string, Record<string, unknown>>;
      };
      const runtimeLocation = `node_modules/${manifest.name}`;
      const nested = Object.keys(shrink.packages).filter(
        (location) =>
          location === runtimeLocation ||
          location.startsWith(`${runtimeLocation}/`),
      );
      expect(nested).toEqual([]);

      const staging = await mkdtemp(join(tmpdir(), "letta-runtime-ci-"));
      try {
        const runtimeRoot = join(staging, "runtime");
        const installer = join(staging, "installer");
        await mkdir(runtimeRoot, { recursive: true });
        await mkdir(installer, { recursive: true });
        await writeFile(
          join(runtimeRoot, "package.json"),
          `${JSON.stringify(
            {
              name: manifest.name,
              version: manifest.version,
              dependencies: manifest.dependencies ?? {},
              optionalDependencies: manifest.optionalDependencies ?? {},
            },
            null,
            2,
          )}\n`,
        );
        await writeFile(join(runtimeRoot, "npm-shrinkwrap.json"), shrinkText);
        const packOutput = execFileSync(
          "bun",
          [
            "pm",
            "pack",
            "--quiet",
            "--ignore-scripts",
            "--destination",
            installer,
          ],
          { cwd: runtimeRoot, encoding: "utf8" },
        );
        const packedPath = packOutput
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.endsWith(".tgz"));
        if (!packedPath)
          throw new Error("bun pm pack did not produce a tarball");
        const tarball = packedPath.startsWith("/")
          ? packedPath
          : join(installer, packedPath.split(/[\\/]/).pop() ?? packedPath);
        const integrity = `sha512-${createHash("sha512")
          .update(await readFile(tarball))
          .digest("base64")}`;
        await writeFile(
          join(installer, "runtime.tgz"),
          await readFile(tarball),
        );
        const root = shrink.packages[""];
        shrink.packages[runtimeLocation] = {
          ...root,
          version: manifest.version,
          resolved: "file:runtime.tgz",
          integrity,
        };
        shrink.packages[""] = {
          dependencies: { [manifest.name]: "file:runtime.tgz" },
        };
        shrink.name = "packaged-shrinkwrap-host";
        shrink.version = "1.0.0";
        const lockedText = `${JSON.stringify(shrink, null, 2)}\n`;
        await writeFile(join(installer, "package-lock.json"), lockedText);
        await writeFile(
          join(installer, "package.json"),
          `${JSON.stringify({
            private: true,
            dependencies: { [manifest.name]: "file:runtime.tgz" },
          })}\n`,
        );
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const key of Object.keys(env)) {
          if (key.toLowerCase().startsWith("npm_config_")) delete env[key];
        }
        delete env.LETTA_DEBUG;
        delete env.DEBUG;
        env.npm_config_cache = join(staging, "npm-cache");
        env.npm_config_registry = "https://registry.npmjs.org";
        execFileSync(
          "npm",
          [
            "ci",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--registry=https://registry.npmjs.org",
          ],
          { cwd: installer, env, stdio: "pipe" },
        );
        expect(
          await readFile(join(installer, "package-lock.json"), "utf8"),
        ).toBe(lockedText);
        const installed = join(
          installer,
          "node_modules",
          ...manifest.name.split("/"),
        );
        expect(existsSync(join(installed, "package.json"))).toBe(true);
        expect(
          existsSync(
            join(installed, "node_modules", ...manifest.name.split("/")),
          ),
        ).toBe(false);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    { timeout: 180_000 },
  );
});
