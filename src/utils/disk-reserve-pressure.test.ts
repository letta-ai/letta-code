import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskReserve, setDiskReserve } from "./disk-reserve";
import { releaseReserveOnFull } from "./disk-reserve-pressure";

test("journal ENOSPC releases the coordinated same-device reserve once", async () => {
  const previous = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  const root = await mkdtemp(join(tmpdir(), "disk-pressure-"));
  const path = join(root, "reserve");
  let notified = 0;
  const reserve = new DiskReserve(path, () => {
    notified++;
  });
  const full = Object.assign(new Error("full"), { code: "ENOSPC" });
  try {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    setDiskReserve(reserve);
    await writeFile(path, "reserve");
    expect((await stat(path)).isFile()).toBe(true);
    expect(await releaseReserveOnFull(root, new Error("other"))).toBe(false);
    if (
      process.platform === "linux" &&
      (await stat("/proc")).dev !== (await stat(root)).dev
    )
      expect(await releaseReserveOnFull("/proc", full)).toBe(false);
    expect(await releaseReserveOnFull(root, full)).toBe(true);
    expect(await releaseReserveOnFull(root, full)).toBe(false);
    expect(notified).toBe(1);
    await writeFile(path, "reserve");
    const uncreated = join(root, "namespace", "listener-journal");
    expect(await releaseReserveOnFull(uncreated, full)).toBe(true);
    await expect(stat(path)).rejects.toThrow();
    expect(notified).toBe(2);
  } finally {
    setDiskReserve(null);
    if (previous === undefined) delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    else process.env.LETTA_MANAGED_CLOUD_RUNTIME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
