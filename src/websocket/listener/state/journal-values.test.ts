import { expect, test } from "bun:test";
import { mkdtemp, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAttachment,
  JournalValues,
} from "@/websocket/listener/state/journal-values";

test("successful and corrupt attachment reads release the file before repair and deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "journal-read-"));
  const values = new JournalValues(root);
  try {
    const text = "abc🌿".repeat(30_000);
    const ref = await values.prepare(text);
    if (!isAttachment(ref)) throw new Error("Expected a staged attachment");
    const path = join(values.directory, ref.sha256);
    expect(await values.read(ref)).toBe(text);
    await writeFile(path, Buffer.alloc(ref.bytes));
    await expect(values.verify(ref)).rejects.toThrow("checksum");
    if (process.platform === "linux") {
      const handles = await Promise.all(
        (await readdir("/proc/self/fd")).map((fd) =>
          readlink(join("/proc/self/fd", fd)).catch(() => undefined),
        ),
      );
      expect(handles).not.toContain(path);
    }
    expect(await values.prepare(text)).toEqual(ref);
    expect(await values.read(ref)).toBe(text);
    await rm(path);
  } finally {
    await values.close();
    await rm(root, { recursive: true, force: true });
  }
});
