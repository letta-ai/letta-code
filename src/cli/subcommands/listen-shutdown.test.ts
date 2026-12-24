import { expect, test } from "bun:test";
import { MANAGED_CLOUD_RUNTIME_ENV } from "@/managed-cloud-runtime";
import {
  __getMonitorBackupWakeIdForTests,
  __setMonitorBackupWakeForTests,
  armMonitorBackup,
  cancelMonitorBackup,
} from "@/tools/impl/monitor-backup";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import { __listenSubcommandTestUtils } from "./listen";

for (const signal of ["SIGTERM", undefined] as const) {
  test(`listener ${signal ?? "exit"} preserves the backup during gateway teardown`, async () => {
    const original = process.env[MANAGED_CLOUD_RUNTIME_ENV];
    process.env[MANAGED_CLOUD_RUNTIME_ENV] = "1";
    const taskId = "monitor_shutdown";
    let armed = false;
    __setMonitorBackupWakeForTests(async ({ action }) => {
      armed = action === "create";
      return { status: "success", content: JSON.stringify({ id: "wake-1" }) };
    });
    backgroundProcesses.set(taskId, {
      kind: "monitor",
      process: { kill() {} },
      command: "watch",
      status: "running",
      exitCode: null,
      stdout: [],
      stderr: [],
    });
    try {
      await armMonitorBackup({
        taskId,
        description: "watch",
        afterSeconds: 60,
        scope: { agentId: "agent-test", conversationId: "conv-test" },
        isRunning: () => true,
      });
      expect(__getMonitorBackupWakeIdForTests(taskId)).toBe("wake-1");
      let statusAtClose: string | undefined;
      await __listenSubcommandTestUtils.closeListenerResources(async () => {
        statusAtClose = backgroundProcesses.get(taskId)?.monitorEndStatus;
        await cancelMonitorBackup(taskId);
      }, signal);
      expect(armed).toBe(true);
      expect(statusAtClose).toBe("paused");
      expect(__getMonitorBackupWakeIdForTests(taskId)).toBeNull();
    } finally {
      backgroundProcesses.delete(taskId);
      await cancelMonitorBackup(taskId);
      __setMonitorBackupWakeForTests(null);
      if (original === undefined) delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
      else process.env[MANAGED_CLOUD_RUNTIME_ENV] = original;
    }
  });
}
