import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { transcribeAudioFile } from "./index";

test.skipIf(process.platform === "win32")(
  "aborting FFmpeg reaps the converter and removes its partial output",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "transcription-test-"));
    const path = process.env.PATH;
    const key = process.env.OPENAI_API_KEY;
    const signal = new AbortController();
    try {
      await writeFile(
        join(root, "ffmpeg"),
        `#!/bin/sh
for output do :; done
echo partial > "$output"
echo "$output" > "${root}/output"
echo $$ > "${root}/pid"
exec /bin/sleep 60
`,
        { mode: 0o755 },
      );
      process.env.PATH = root;
      process.env.OPENAI_API_KEY = "test";
      const result = transcribeAudioFile(
        join(root, "voice.amr"),
        signal.signal,
      );
      const deadline = Date.now() + 3000;
      while (!(await readdir(root)).includes("pid")) {
        if (Date.now() > deadline) throw new Error("FFmpeg did not start");
        await delay(10);
      }
      const pid = Number(await readFile(join(root, "pid"), "utf8"));
      const output = (await readFile(join(root, "output"), "utf8")).trim();
      signal.abort();
      expect((await result).success).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await readFile(output).catch(() => null)).toBeNull();
    } finally {
      signal.abort();
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      if (key === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = key;
      await rm(root, { recursive: true, force: true });
    }
  },
);
