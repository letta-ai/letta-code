import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSubagentLauncher } from "./subagent-launcher";

test.skipIf(process.platform === "win32")(
  "starts the packaged CLI with the parent runtime on a desktop PATH",
  () => {
    const directory = mkdtempSync(join(tmpdir(), "letta-runtime-"));
    try {
      const entrypoint = join(directory, "letta.js");
      writeFileSync(
        entrypoint,
        "#!/usr/bin/env node\nconsole.log(process.execPath, process.argv[2]);\n",
        { mode: 0o755 },
      );
      const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
      const launcher = resolveSubagentLauncher(["child"], {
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
