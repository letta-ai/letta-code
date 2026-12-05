import { describe, expect, test } from "bun:test";
import { parseLettaPackageManifest } from "@/mods/package-manifest";

function errorPathsFor(packageJson: unknown): string[] {
  const result = parseLettaPackageManifest(packageJson);
  if (result.ok) return [];
  return result.errors.map((error) => error.path);
}

describe("Letta package manifest", () => {
  test("rejects invalid manifestVersion", () => {
    expect(
      errorPathsFor({
        letta: {
          manifestVersion: 2,
          mods: ["mods/index.ts"],
        },
      }),
    ).toContain("letta.manifestVersion");
  });

  test("rejects missing, non-array, and empty mods", () => {
    expect(errorPathsFor({ letta: { manifestVersion: 1 } })).toContain(
      "letta.mods",
    );
    expect(
      errorPathsFor({ letta: { manifestVersion: 1, mods: "mods/index.ts" } }),
    ).toContain("letta.mods");
    expect(
      errorPathsFor({ letta: { manifestVersion: 1, mods: [] } }),
    ).toContain("letta.mods");
  });

  test("rejects unsafe mod entry paths", () => {
    const entries = [
      "",
      "/tmp/mod.ts",
      "../mod.ts",
      "mods/../mod.ts",
      "mods\\index.ts",
      "mods/index.json",
      "C:/Users/caren/mod.ts",
      "C:\\Users\\caren\\mod.ts",
      "\\\\server\\share\\mod.ts",
    ];

    const result = parseLettaPackageManifest({
      letta: {
        manifestVersion: 1,
        mods: entries,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors.map((error) => error.path)).toEqual(
      entries.map((_, index) => `letta.mods[${index}]`),
    );
  });

  test("rejects unknown capabilities and non-string capability entries", () => {
    const result = parseLettaPackageManifest({
      letta: {
        manifestVersion: 1,
        mods: ["mods/index.ts"],
        capabilities: ["commands", "ui.unknown", 1],
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors.map((error) => error.path)).toEqual([
      "letta.capabilities[1]",
      "letta.capabilities[2]",
    ]);
  });

  test("rejects malformed engines", () => {
    const result = parseLettaPackageManifest({
      letta: {
        manifestVersion: 1,
        mods: ["mods/index.ts"],
        engines: {
          lettaCodeCli: "1.2.3+build+extra",
          lettaCodeDesktop: 1,
          unknownRuntime: ">=1.0.0",
        },
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors.map((error) => error.path).sort()).toEqual([
      "letta.engines.lettaCodeCli",
      "letta.engines.lettaCodeDesktop",
      "letta.engines.unknownRuntime",
    ]);
  });
});
