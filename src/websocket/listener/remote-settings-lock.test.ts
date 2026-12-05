import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeTestDir } from "@/test-utils/test-fs";
import { getOwnProcessStartTime } from "@/utils/process-liveness";
import {
  releaseRemoteSettingsLock,
  releaseRemoteSettingsLockSync,
  tryAcquireRemoteSettingsLock,
  tryAcquireRemoteSettingsLockSync,
} from "./remote-settings-lock";

describe("remote settings cross-process lock", () => {
  let tempRoot: string | null = null;

  afterEach(async () => {
    if (tempRoot) await removeTestDir(tempRoot);
    tempRoot = null;
  });

  test("reclaims a lock whose live pid was reused in both sync and async paths", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-settings-lock-"));
    const lockPath = path.join(tempRoot, "remote-settings.json.lock");
    const staleToken = `${process.pid}-stale-owner\n1970-01-01`;

    await writeFile(lockPath, staleToken);
    const syncHandle = tryAcquireRemoteSettingsLockSync(lockPath);
    expect(syncHandle).not.toBeNull();
    if (syncHandle) releaseRemoteSettingsLockSync(syncHandle);

    await writeFile(lockPath, staleToken);
    const asyncHandle = await tryAcquireRemoteSettingsLock(lockPath);
    expect(asyncHandle).not.toBeNull();
    if (asyncHandle) await releaseRemoteSettingsLock(asyncHandle);
  });

  test("keeps a lock whose live pid has a matching start time or legacy format", async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), "letta-settings-lock-"));
    const lockPath = path.join(tempRoot, "remote-settings.json.lock");
    const started = await getOwnProcessStartTime();

    if (started) {
      await writeFile(lockPath, `${process.pid}-live-owner\n${started}`);
      expect(tryAcquireRemoteSettingsLockSync(lockPath)).toBeNull();
      expect(await tryAcquireRemoteSettingsLock(lockPath)).toBeNull();
    }

    await writeFile(lockPath, `${process.pid}-legacy-owner`);
    expect(tryAcquireRemoteSettingsLockSync(lockPath)).toBeNull();
    expect(await tryAcquireRemoteSettingsLock(lockPath)).toBeNull();
  });
});
