import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { resizeImageIfNeeded } from "./image-resize.magick";

const magick = Bun.which("magick");
const identify = Bun.which("identify");
const convert = Bun.which("convert");

test.skipIf(!magick && (process.platform === "win32" || !identify || !convert))(
  "resizes large images and preserves small PNG bytes through ImageMagick pipes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "image-resize-"));
    const path = process.env.PATH;
    try {
      if (!magick) {
        await writeFile(
          join(root, "magick"),
          `#!/bin/sh\nif [ "$1" = identify ]; then shift; exec "${identify}" "$@"; fi\nexec "${convert}" "$@"\n`,
          { mode: 0o755 },
        );
        process.env.PATH = root + delimiter + path;
      }
      for (const width of [40, 2400]) {
        const input = await sharp({
          create: { width, height: 120, channels: 3, background: "white" },
        })
          .png()
          .toBuffer();
        const result = await resizeImageIfNeeded(input, "image/png");
        expect(result.resized).toBe(width > 2000);
        expect(result.width).toBe(Math.min(width, 2000));
        expect(result.mediaType).toBe("image/png");
        const data = Buffer.from(result.data, "base64");
        expect((await sharp(data).metadata()).width).toBe(result.width);
        if (width === 40) expect(data).toEqual(input);
      }
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    }
  },
);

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
