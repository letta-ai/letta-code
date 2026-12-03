import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseReserveOnFull } from "./disk-reserve-pressure";

test("journal ENOSPC uses the coordinated reserve or releases the same-device reserve once", async () => {
  const previous = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  const root = await mkdtemp(join(tmpdir(), "disk-pressure-"));
  const path = join(root, "reserve");
  let notified = 0;
  let sampled = 0;
  const reserve = {
    path,
    notify: () => {
      notified++;
    },
    update: async (sample: { path: string; availableBytes: number }) => {
      expect(sample.path).toBe(root);
      expect(sample.availableBytes).toBe(0);
      sampled++;
      return true;
    },
  };
  const full = Object.assign(new Error("full"), { code: "ENOSPC" });
  try {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    await writeFile(path, "reserve");
    expect(
      await releaseReserveOnFull(
        { ...reserve, cancelCreation() {} },
        root,
        full,
      ),
    ).toBe(true);
    expect(sampled).toBe(1);
    expect((await stat(path)).isFile()).toBe(true);
    expect(await releaseReserveOnFull(reserve, root, new Error("other"))).toBe(
      false,
    );
    if (
      process.platform === "linux" &&
      (await stat("/proc")).dev !== (await stat(root)).dev
    )
      expect(await releaseReserveOnFull(reserve, "/proc", full)).toBe(false);
    expect(await releaseReserveOnFull(reserve, root, full)).toBe(true);
    expect(await releaseReserveOnFull(reserve, root, full)).toBe(false);
    expect(notified).toBe(1);
    await writeFile(path, "reserve");
    const uncreated = join(root, "namespace", "listener-journal");
    expect(await releaseReserveOnFull(reserve, uncreated, full)).toBe(true);
    await expect(stat(path)).rejects.toThrow();
    expect(notified).toBe(2);
  } finally {
    if (previous === undefined) delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    else process.env.LETTA_MANAGED_CLOUD_RUNTIME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
