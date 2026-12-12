import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runBoundedChild } from "@/utils/bounded-child";
import {
  detectSandboxBackend,
  resetSandboxAvailabilityCache,
  sandboxChecks,
} from "./availability";

test.skipIf(process.platform !== "linux")(
  "100 callers share bwrap capability checks, forced rechecks and PATH changes preserve refusals",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "bwrap-probe-"));
    const file = join(root, "bwrap");
    const log = join(root, "calls");
    const original = process.env.PATH;
    try {
      process.env.PATH = root;
      await writeFile(file, `#!/bin/sh\necho "$*" >> "${log}"\nexit 0\n`, {
        mode: 0o755,
      });
      const resolve = (force = false) => detectSandboxBackend({ force });
      for (const result of await Promise.all(
        Array.from({ length: 100 }, () => resolve()),
      )) {
        expect(result).toMatchObject({ backend: "bwrap", bwrapPath: file });
      }
      const calls =
        "--version\n--unshare-user --unshare-pid --ro-bind / / --proc /proc /bin/true\n";
      expect(await readFile(log, "utf8")).toBe(calls);
      await writeFile(
        file,
        `#!/bin/sh\necho "$*" >> "${log}"\n[ "$1" = "--version" ]\n`,
      );
      expect((await resolve()).backend).toBe("bwrap");
      for (const result of await Promise.all(
        Array.from({ length: 100 }, () => resolve(true)),
      )) {
        expect(result).toEqual({
          backend: null,
          reason: "bwrap present but user namespaces are unavailable",
        });
      }
      expect(await readFile(log, "utf8")).toBe(calls + calls);
      process.env.PATH = join(root, "missing");
      expect(await resolve()).toEqual({
        backend: null,
        reason: "bwrap not found on PATH",
      });
    } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
      resetSandboxAvailabilityCache();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("Seatbelt eligibility requires a successful sandboxed invocation", () => {
  const checks = sandboxChecks("darwin");
  const file = "/usr/bin/sandbox-exec";
  expect(checks.next().value).toEqual({ file });
  expect(checks.next(true).value).toEqual({
    file,
    args: ["-p", "(version 1)(allow default)", "/usr/bin/true"],
  });
  expect(checks.next(false).value).toMatchObject({ backend: null });
});

test.skipIf(process.platform === "win32")(
  "busy media children cannot mark a working sandbox unavailable",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "bwrap-load-"));
    const original = process.env.PATH;
    const controller = new AbortController();
    const marker = join(root, "ready");
    const jobs: Promise<unknown>[] = [];
    try {
      await writeFile(join(root, "bwrap"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      process.env.PATH = root;
      for (let i = 0; i < 4; i++) {
        jobs.push(
          runBoundedChild(
            process.execPath,
            [
              "-e",
              'require("node:fs").appendFileSync(process.argv[1], "x"); setInterval(() => {}, 10000)',
              marker,
            ],
            { timeoutMs: 15_000, signal: controller.signal },
          ).catch(() => undefined),
        );
      }
      const deadline = Date.now() + 3000;
      while ((await readFile(marker, "utf8").catch(() => "")) !== "xxxx") {
        if (Date.now() >= deadline) throw new Error("Children did not start");
        await delay(10);
      }
      expect((await detectSandboxBackend({ platform: "linux" })).backend).toBe(
        "bwrap",
      );
    } finally {
      controller.abort();
      await Promise.all(jobs);
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
      resetSandboxAvailabilityCache();
      await rm(root, { recursive: true, force: true });
    }
  },
  12_000,
);
