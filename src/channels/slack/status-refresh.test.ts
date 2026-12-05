import { afterEach, expect, mock, test } from "bun:test";
import { makeSource } from "@/channels/gateway-test-support";
import {
  createSlackStatusController,
  type SlackStatusController,
} from "./status-controller";

const controllers: SlackStatusController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.clear();
});

function setup() {
  const writes: string[] = [];
  const setStatus = mock(async (args: { status: string }) => {
    writes.push(args.status);
  });
  const controller = createSlackStatusController({
    ensureApp: async () => undefined,
    ensureWriteClient: async () => ({ assistant: { threads: { setStatus } } }),
    resolveKnownThreadRoot: (id) => id,
  });
  controllers.push(controller);
  const source = makeSource({
    channel: "slack",
    accountId: "account",
    chatId: "C123",
    threadId: "100.1",
    messageId: "100.2",
  });
  return { controller, source, setStatus, writes };
}

test("in-flight and queued refreshes cannot leave activity visible after a reply", async () => {
  const h = setup();
  await h.controller.activate(h.source, "is working...", "Inspect files");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let visible = "is working...";
  h.setStatus.mockImplementation(async (args) => {
    visible = args.status;
  });
  h.setStatus.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    visible = "is working...";
  });
  const firstRefresh = h.controller.handleLifecycle({
    type: "queued",
    source: h.source,
  });
  await started.promise;
  const secondRefresh = h.controller.handleLifecycle({
    type: "queued",
    source: h.source,
  });
  await Bun.sleep(0);
  visible = "";
  h.controller.markAutoClearedForMessage({ ...h.source });
  release.resolve();
  await Promise.all([firstRefresh, secondRefresh]);
  expect(visible).toBe("");
  expect(h.setStatus).toHaveBeenCalledTimes(3);
  expect(h.controller.activeSources()).toEqual([]);
  await h.controller.handleLifecycle({ type: "queued", source: h.source });
  expect(h.setStatus).toHaveBeenCalledTimes(3);
});

test("closing the controller prevents a queued refresh from writing", async () => {
  const h = setup();
  await h.controller.activate(h.source, "is working...", "Inspect files");
  const refresh = h.controller.handleLifecycle({
    type: "queued",
    source: h.source,
  });
  h.controller.clear();
  await refresh;
  expect(h.setStatus).toHaveBeenCalledTimes(1);
});
