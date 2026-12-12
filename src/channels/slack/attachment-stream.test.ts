import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testOverrideChannelsRoot } from "@/channels/config";
import { removeTestDir } from "@/test-utils/test-fs";
import { saveSlackAttachmentStream } from "./attachment-stream";

let channelsRoot: string | null = null;

beforeEach(async () => {
  channelsRoot = await mkdtemp(join(tmpdir(), "letta-slack-stream-"));
  __testOverrideChannelsRoot(channelsRoot);
});

afterEach(async () => {
  __testOverrideChannelsRoot(null);
  if (channelsRoot) {
    await removeTestDir(channelsRoot);
    channelsRoot = null;
  }
});

async function listInboundFiles(): Promise<string[]> {
  if (!channelsRoot) {
    throw new Error("Expected Slack stream test root");
  }
  const inboundDir = join(channelsRoot, "slack", "inbound", "account-1");
  return await readdir(inboundDir);
}

test("a stalled stream fails with a read-idle timeout and removes the partial file", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });

  await expect(
    saveSlackAttachmentStream({
      accountId: "account-1",
      fileName: "archive.zip",
      body,
      readIdleTimeoutMs: 25,
    }),
  ).rejects.toMatchObject({
    name: "SlackAttachmentDownloadError",
    reason: "download_failed",
    message: expect.stringContaining("stalled"),
  });
  expect(await listInboundFiles()).toEqual([]);
});

test("aborting the signal fails the stream and removes the partial file", async () => {
  const abortController = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });

  const savePromise = saveSlackAttachmentStream({
    accountId: "account-1",
    fileName: "archive.zip",
    body,
    signal: abortController.signal,
  });
  abortController.abort();

  await expect(savePromise).rejects.toMatchObject({
    name: "SlackAttachmentDownloadError",
    reason: "download_failed",
    message: expect.stringContaining("aborted"),
  });
  expect(await listInboundFiles()).toEqual([]);
});
