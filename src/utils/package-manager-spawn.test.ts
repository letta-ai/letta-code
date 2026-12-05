import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPackageManagerProcessFactory } from "@/utils/package-manager-spawn";

test.skipIf(process.platform !== "win32")(
  "executes a cmd shim with argument boundaries intact on Windows",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-package-manager-spawn-"));
    const scriptPath = join(root, "print-args.cjs");
    const shimPath = join(root, "npm.cmd");
    writeFileSync(
      scriptPath,
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );
    writeFileSync(shimPath, '@echo off\r\nnode "%~dp0\\print-args.cjs" %*\r\n');

    try {
      const launcher = getPackageManagerProcessFactory();
      const child = launcher(shimPath, ["package name", "literal&value"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      child.stdout?.on("data", (chunk) => stdout.push(String(chunk)));
      child.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });

      expect(code).toBe(0);
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toEqual([
        "package name",
        "literal&value",
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);
