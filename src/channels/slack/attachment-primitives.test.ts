import { expect, mock, test } from "bun:test";
import {
  collectSlackFiles,
  fetchSlackFile,
  resolveSlackMessageFiles,
  type SlackAttachmentReadClient,
  type SlackFileFetcher,
} from "./attachment-primitives";

function createClient(params?: {
  history?: (args: Record<string, unknown>) => Promise<unknown>;
  replies?: (args: Record<string, unknown>) => Promise<unknown>;
}): SlackAttachmentReadClient {
  return {
    conversations: {
      history: mock(params?.history ?? (async () => ({ messages: [] }))),
      replies: mock(params?.replies ?? (async () => ({ messages: [] }))),
    },
  };
}

function bodyResponse(bytes: number[] = [1], init?: ResponseInit): Response {
  return new Response(new Uint8Array(bytes), init);
}

test("collectSlackFiles caps one Slack message at eight attachments", () => {
  const files = Array.from({ length: 10 }, (_, index) => ({
    id: `F${index}`,
    name: `${index}.png`,
  }));
  expect(collectSlackFiles({ files }).map((file) => file.id)).toEqual(
    files.slice(0, 8).map((file) => file.id),
  );
});

test("resolveSlackMessageFiles validates the exact thread reply timestamp", async () => {
  const client = createClient({
    replies: async () => ({
      messages: [
        { ts: "100.19", files: [{ id: "FOLDER" }] },
        { ts: "100.2", files: [{ id: "FEXACT" }] },
      ],
    }),
  });

  await expect(
    resolveSlackMessageFiles({
      channelId: "C123",
      threadTs: "100.1",
      messageTs: "100.2",
      client,
    }),
  ).resolves.toEqual([
    {
      id: "FEXACT",
      name: undefined,
      mimetype: undefined,
      size: undefined,
      url_private: undefined,
      url_private_download: undefined,
    },
  ]);
});

test("resolveSlackMessageFiles treats malformed replies payloads as missing", async () => {
  for (const payload of [
    null,
    [],
    { messages: null },
    { messages: "invalid" },
  ]) {
    const client = createClient({ replies: async () => payload });

    await expect(
      resolveSlackMessageFiles({
        channelId: "C123",
        threadTs: "100.1",
        messageTs: "100.2",
        client,
      }),
    ).resolves.toBeNull();
  }
});

test("fetchSlackFile rejects non-Slack and non-HTTPS source URLs before fetching", async () => {
  const fetcher = mock(async () => bodyResponse());

  await expect(
    fetchSlackFile({
      token: "xoxb-test",
      file: { url_private_download: "https://slack.com.evil.test/file.png" },
      fetcher,
    }),
  ).rejects.toThrow("Refusing non-Slack attachment host");
  await expect(
    fetchSlackFile({
      token: "xoxb-test",
      file: { url_private_download: "http://files.slack.com/file.png" },
      fetcher,
    }),
  ).rejects.toThrow("Unsupported Slack file protocol");
  expect(fetcher).not.toHaveBeenCalled();
});

test("fetchSlackFile keeps authorization on a same-origin redirect", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: SlackFileFetcher = mock(async (input, init) => {
    calls.push({ url: String(input), init });
    return calls.length === 1
      ? new Response(null, {
          status: 302,
          headers: { location: "/download/file.png" },
        })
      : bodyResponse([1, 2], {
          headers: { "content-type": "image/png", "content-length": "2" },
        });
  });

  const fetched = await fetchSlackFile({
    token: "xoxb-test",
    file: {
      id: "F1",
      url_private_download: "https://files.slack.com/files-pri/F1/file",
    },
    fetcher,
  });

  expect(calls).toEqual([
    {
      url: "https://files.slack.com/files-pri/F1/file",
      init: {
        headers: { Authorization: "Bearer xoxb-test" },
        redirect: "manual",
      },
    },
    {
      url: "https://files.slack.com/download/file.png",
      init: {
        headers: { Authorization: "Bearer xoxb-test" },
        redirect: "follow",
      },
    },
  ]);
  expect(fetched).toMatchObject({
    fileName: "file.png",
    mimeType: "image/png",
    contentLength: 2,
  });
});

test("fetchSlackFile strips authorization from a cross-origin redirect", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: SlackFileFetcher = mock(async (input, init) => {
    calls.push({ url: String(input), init });
    return calls.length === 1
      ? new Response(null, {
          status: 302,
          headers: { location: "https://signed.example.test/file.png" },
        })
      : bodyResponse([1]);
  });

  await fetchSlackFile({
    token: "xoxb-test",
    file: { url_private: "https://files.slack.com/original.png" },
    fetcher,
  });

  expect(calls[0]?.init?.headers).toEqual({
    Authorization: "Bearer xoxb-test",
  });
  expect(calls[1]).toEqual({
    url: "https://signed.example.test/file.png",
    init: { redirect: "follow" },
  });
});
