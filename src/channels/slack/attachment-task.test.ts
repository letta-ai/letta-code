import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ChannelMessageAttachment } from "@/channels/types";
import { killBackgroundProcess } from "@/tools/impl/kill-bash";
import {
  __resetBackgroundOutputDirForTests,
  backgroundProcesses,
} from "@/tools/impl/process_manager";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import { runSlackAttachmentDownloadTask } from "./attachment-task";

const ATTACHMENT: ChannelMessageAttachment = {
  id: "FLARGE",
  name: "archive.zip",
  mimeType: "application/zip",
  sizeBytes: 5,
  kind: "file",
  localPath: "/tmp/channels/slack/inbound/account-1/archive.zip",
};
const RUNTIME_SCOPE = { agentId: "agent-1", conversationId: "conv-slack" };
let queued: QueuedMessage[] = [];

beforeEach(() => {
  backgroundProcesses.clear();
  queued = [];
  clearPendingMessages();
  setMessageQueueAdder((message) => {
    queued.push(message);
  });
});

afterEach(() => {
  setMessageQueueAdder(null);
  clearPendingMessages();
  backgroundProcesses.clear();
  __resetBackgroundOutputDirForTests();
});

test("slow downloads yield a background task id and finish afterwards", async () => {
  let resolveDownload: (attachment: ChannelMessageAttachment) => void = () => {
    throw new Error("download was never started");
  };
  const download = mock(
    (_signal: AbortSignal) =>
      new Promise<ChannelMessageAttachment>((resolve) => {
        resolveDownload = resolve;
      }),
  );

  const result = await runSlackAttachmentDownloadTask({
    description: "Slack attachment download FLARGE",
    download,
    runtimeScope: RUNTIME_SCOPE,
    yieldTimeMs: 20,
  });

  if (result.outcome !== "backgrounded") {
    throw new Error(`Expected backgrounded outcome, got ${result.outcome}`);
  }
  expect(result.taskId).toMatch(/^download_\d+$/);

  const entry = backgroundProcesses.get(result.taskId);
  expect(entry?.status).toBe("running");

  resolveDownload(ATTACHMENT);
  await Bun.sleep(1);

  const settled = backgroundProcesses.get(result.taskId);
  expect(settled?.status).toBe("completed");
  expect(readFileSync(settled?.outputFile as string, "utf-8")).toContain(
    ATTACHMENT.localPath as string,
  );

  expect(queued).toHaveLength(1);
  const [notification] = queued;
  expect(notification?.kind).toBe("task_notification");
  expect(notification?.agentId).toBe(RUNTIME_SCOPE.agentId);
  expect(notification?.conversationId).toBe(RUNTIME_SCOPE.conversationId);
  expect(notification?.text).toContain(`<task-id>${result.taskId}</task-id>`);
  expect(notification?.text).toContain("<status>completed</status>");
  expect(notification?.text).toContain(ATTACHMENT.localPath as string);
  expect(notification?.text).toContain(result.outputFile);
});

test("TaskStop cancels a backgrounded download without a notification", async () => {
  const result = await runSlackAttachmentDownloadTask({
    description: "Slack attachment download FLARGE",
    download: (signal) =>
      new Promise<ChannelMessageAttachment>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("Slack attachment download was aborted.")),
          { once: true },
        );
      }),
    runtimeScope: RUNTIME_SCOPE,
    yieldTimeMs: 20,
  });
  if (result.outcome !== "backgrounded") {
    throw new Error(`Expected backgrounded outcome, got ${result.outcome}`);
  }

  expect(killBackgroundProcess(result.taskId)).toBe(true);
  await Bun.sleep(1);

  expect(queued).toHaveLength(0);
});
