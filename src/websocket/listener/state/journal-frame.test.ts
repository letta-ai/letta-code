import { expect, test } from "bun:test";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame, readOpenFrame } from "./journal-frame";
import { readAt, writeAt } from "./state-files";

for (const kind of ["manifest", "segment"]) {
  test(`every torn header and body cut in the ${kind} recovers only at the end of the log`, async () => {
    const root = await mkdtemp(join(tmpdir(), "listener-frames-"));
    const file = await open(join(root, kind), "wx+");
    try {
      const epoch = kind === "manifest" ? 0 : 1;
      const body = (lsn: number) =>
        Buffer.from(
          JSON.stringify(
            kind === "manifest"
              ? { version: 1, sequence: lsn, active: { id: "LSJ1" } }
              : [[{ table: "t", key: "k", scope: "s", value: String(lsn) }]],
          ),
        );
      const prefix = encodeFrame(epoch, 1, 1, body(1));
      const middle = encodeFrame(epoch, 2, 1, body(2));
      const later = encodeFrame(epoch, 3, 1, body(3));
      const inspect = () =>
        readOpenFrame(file, prefix.length, 1, (writer, first) => {
          if (writer !== epoch || first !== 2) throw new Error("sequence gap");
        });
      await writeAt(file, prefix, 0);
      for (let cut = 0; cut < middle.length; cut++) {
        const length = middle.length - cut;
        const noise = Buffer.from(
          Array.from({ length }, (_, i) => (i * 37 + cut * 17 + 7) % 256),
        );
        for (const fill of [Buffer.alloc(0), Buffer.alloc(length), noise]) {
          const damaged = Buffer.concat([middle.subarray(0, cut), fill]);
          if (damaged.equals(middle)) continue;
          await writeAt(file, damaged, prefix.length);
          await file.truncate(prefix.length + damaged.length);
          expect(await inspect()).toBeNull();
          expect((await file.stat()).size).toBe(prefix.length);
          await writeAt(file, Buffer.concat([damaged, later]), prefix.length);
          await expect(inspect()).rejects.toThrow();
          expect((await file.stat()).size).toBe(
            prefix.length + damaged.length + later.length,
          );
        }
      }
      const padding = Buffer.alloc(65536 - 2, 0x35);
      await writeAt(file, Buffer.concat([padding, later]), prefix.length);
      await expect(inspect()).rejects.toThrow("interior");
      expect(await readAt(file, prefix.length, 0)).toEqual(prefix);
    } finally {
      await file.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
}
