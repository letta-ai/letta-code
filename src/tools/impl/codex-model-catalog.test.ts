import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsManager } from "@/settings-manager";
import {
  __resetCodexSessionsForTests,
  listCodexModels,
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

test("reports a missing codex executable instead of a stdin EPIPE", async () => {
  const emptyPath = mkdtempSync(join(tmpdir(), "letta-codex-missing-"));
  try {
    await expect(
      listCodexModels(process.cwd(), { PATH: emptyPath, Path: emptyPath }),
    ).rejects.toThrow("Required executable 'codex' was not found on PATH");
  } finally {
    rmSync(emptyPath, { force: true, recursive: true });
  }
});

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

test.each([undefined, model.id])(
  "validates against the catalog default or resolved model ID (%s)",
  async (resolvedModel) => {
    const fake = new FakeCodexTransport();
    fake.startedModel = resolvedModel;
    fake.modelPageSize = 1;
    fake.models = [
      {
        model: "gpt-5.3",
        supportedReasoningEfforts: [{ reasoningEffort: "none" }],
      },
      model,
    ];
    await expect(
      startCodexTurn(
        { ...options, reasoningEffort: "none" },
        { createTransport: () => fake.transport() },
      ),
    ).rejects.toThrow(
      `Codex model ${resolvedModel ?? model.model} does not support reasoning_effort "none". Supported values are low, medium, high.`,
    );
    expect(fake.requests.map(({ method }) => method).slice(3)).toEqual([
      "thread/start",
      "model/list",
      "model/list",
    ]);
    expect(fake.killed).toBe(true);
  },
);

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

test("rejects an unsupported effort on a warm follow-up and accepts a subsequent valid turn", async () => {
  const fake = new FakeCodexTransport();
  fake.startedModel = model.model;
  fake.models = [model];
  const initial = await startCodexTurn(options, {
    createTransport: () => fake.transport(),
  });
  fake.complete();
  await initial.completion;
  const followUp = { ...options, threadId: initial.threadId };
  await expect(
    sendCodexMessage({ ...followUp, reasoningEffort: "none" }),
  ).rejects.toThrow(
    'Codex model gpt-5.4 does not support reasoning_effort "none"',
  );
  expect(
    fake.requests.filter(({ method }) => method === "turn/start"),
  ).toHaveLength(1);
  expect(fake.killed).toBe(false);
  fake.onTurnStarted = () => fake.complete();
  const next = await sendCodexMessage({ ...followUp, reasoningEffort: "low" });
  expect(await next.completion).toMatchObject({ success: true });
  expect(fake.requests.at(-1)).toMatchObject({
    method: "turn/start",
    params: { effort: "low" },
  });
});
