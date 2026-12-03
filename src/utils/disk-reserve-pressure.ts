import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { updateDiskReserve } from "@/utils/disk-reserve";

export async function releaseReserveOnFull(
  path: string,
  error: unknown,
): Promise<boolean> {
  if (
    !isManagedCloudRuntime() ||
    (error as NodeJS.ErrnoException | null)?.code !== "ENOSPC"
  )
    return false;
  return updateDiskReserve({ path, totalBytes: 1, availableBytes: 0 });
}
