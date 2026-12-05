import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resizeImageIfNeeded } from "./image-resize.magick";

test.skipIf(process.platform === "win32")(
  "cancelling image inspection reaps the ImageMagick process",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "magick-abort-"));
    const path = process.env.PATH;
    const abort = new AbortController();
    try {
      await writeFile(
        join(root, "magick"),
        `#!/bin/sh\necho $$ > "${root}/pid"\nexec /bin/sleep 60\n`,
        { mode: 0o755 },
      );
      process.env.PATH = root;
      const result = resizeImageIfNeeded(
        Buffer.from("image"),
        "image/png",
        abort.signal,
      ).catch((error) => error);
      const deadline = Date.now() + 3000;
      let pid = 0;
      while (!pid) {
        if (Date.now() > deadline) throw new Error("ImageMagick did not start");
        pid = Number(await readFile(join(root, "pid"), "utf8").catch(() => ""));
        await delay(10);
      }
      abort.abort();
      expect((await result).name).toBe("AbortError");
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      abort.abort();
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    }
  },
);
