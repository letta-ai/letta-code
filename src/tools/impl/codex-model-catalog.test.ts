import { afterEach, beforeAll, expect, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import {
  __resetCodexSessionsForTests,
  sendCodexMessage,
  startCodexTurn,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";

beforeAll(() => settingsManager.initialize());
afterEach(() => __resetCodexSessionsForTests());

const options = { prompt: "Work", parentAgentId: "parent", cwd: "/repo" };
const model = {
  id: "gpt-5.4-id",
  model: "gpt-5.4",
  isDefault: true,
  supportedReasoningEfforts: ["low", "medium", "high"].map(
    (reasoningEffort) => ({
      reasoningEffort,
    }),
  ),
};

test("rejects an unknown effort with an empty catalog before starting a thread", async () => {
  const fake = new FakeCodexTransport();
  await expect(
    startCodexTurn(
      { ...options, model: model.model, reasoningEffort: "bogus" },
      { createTransport: () => fake.transport() },
    ),
  ).rejects.toThrow(
    'Codex model gpt-5.4 does not support reasoning_effort "bogus". Supported values are none, minimal, low, medium, high, xhigh, max, ultra.',
  );
  expect(fake.requests.map(({ method }) => method).slice(-1)).toEqual([
    "model/list",
  ]);
  expect(fake.killed).toBe(true);
});

test("disposes a cold follow-up with an unsupported effort for the resumed model", async () => {
  const fake = new FakeCodexTransport();
  fake.resumedModel = model.model;
  fake.models = [model];
  await expect(
    sendCodexMessage(
      { ...options, threadId: "thread-1", reasoningEffort: "none" },
      { createTransport: () => fake.transport() },
    ),
  ).rejects.toThrow(
    'Codex model gpt-5.4 does not support reasoning_effort "none"',
  );
  expect(fake.requests.map(({ method }) => method).slice(3)).toEqual([
    "thread/resume",
    "model/list",
  ]);
  expect(fake.killed).toBe(true);
});
