import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateCommandPolicy } from "@/permissions/org-command-policy";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  runAntigravityTurn,
  sendAntigravityMessage,
} from "./antigravity-session";
import { persistNativeSessionOwner } from "./native-session-owner";
import { backgroundTasks } from "./process_manager";
import { handoff } from "./subagent-tools";

test("a different agent cannot resume or enqueue a turn on an owned Antigravity conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "letta-antigravity-owner-"));
  const configDir = process.env.LETTA_CONFIG_DIR;
  try {
    process.env.LETTA_CONFIG_DIR = dir;
    const id = randomUUID();
    persistNativeSessionOwner("antigravity", id, {
      agentId: "owner",
      conversationId: "conversation",
    });
    const options = {
      parentAgentId: "other",
      resumeSessionId: id,
      prompt: "continue",
      cwd: dir,
    };
    expect(() => sendAntigravityMessage(options, {}, {})).toThrow(
      "does not belong",
    );
    const result = await runAntigravityTurn(options, {}, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("does not belong");
  } finally {
    if (configDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = configDir;
    await rm(dir, { recursive: true, force: true });
  }
});

const fixture = `#!/usr/bin/env node
let sessionId = require("node:crypto").randomUUID();
const fs = require("node:fs");
const lines = require("node:readline").createInterface({input: process.stdin});
const send = (message) => console.log(JSON.stringify({jsonrpc: "2.0", ...message}));
const result = (id, value = {}) => send({id, result: value});
const update = (text) => send({method: "session/update", params: {sessionId, update: {
  sessionUpdate: "agent_message_chunk", content: {type: "text", text}
}}});
let active;
const modelConfig = JSON.parse(process.env.TEST_AGY_MODEL_CONFIG ?? "null");
const legacyModels = JSON.parse(process.env.TEST_AGY_LEGACY_MODELS ?? "null");
const configModelIds = modelConfig?.options
  .flatMap((option) => option.options ?? [option])
  .map((option) => option.value);
const legacyModelIds = legacyModels?.map((option) => option.modelId);
let model = modelConfig?.currentValue;
const setModel = (id, method, value, offeredModels) => {
  if (value === model) {
    send({id, error: {code: -32602, message: "Model is already selected"}});
  } else if (offeredModels && !offeredModels.includes(value)) {
    send({id, error: {code: -32602, message: "Unknown model ID: " + value}});
  } else {
    model = value;
    fs.writeFileSync("model-method", method);
    result(id);
  }
};
lines.on("line", (line) => {
  const {id, method, params, result: response} = JSON.parse(line);
  switch (method) {
    case "initialize":
      fs.writeFileSync("temp-path", process.env.TMPDIR);
      for (let index = 3; process.argv[index] === "--add-dir"; index += 2) {
        const dir = process.argv[index + 1];
        const join = require("node:path").join;
        for (const name of ["probe", "other-probe", "video-generation", "speech-generation"]) {
          const skill = join(dir, ".agents", "skills", name, "SKILL.md");
          if (fs.existsSync(skill)) {
            fs.writeFileSync("skill-" + name, skill);
            fs.writeFileSync("contents-" + name, fs.readFileSync(skill));
          }
        }
      }
      result(id, {agentInfo: {version: process.env.TEST_AGY_VERSION}, agentCapabilities: {sessionCapabilities: {close: {}}}});
      break;
    case "authenticate": result(id); break;
    case "session/load":
      sessionId = params.sessionId;
    case "session/new": {
      const configOptions = [{id: "thought_level", category: "thought_level", type: "select"}];
      if (modelConfig) configOptions.push(modelConfig);
      result(id, {sessionId, configOptions, models: legacyModels && {availableModels: legacyModels}});
      break;
    }
    case "session/set_config_option":
      if (modelConfig && params.configId === modelConfig.id && params.sessionId === sessionId) {
        setModel(id, method, params.value, configModelIds);
        break;
      }
      send({id, error: {code: -32602, message: "Thinking level " + params.value + " is not offered"}});
      break;
    case "session/set_model":
      setModel(id, method, params.modelId, legacyModelIds);
      break;
    case "session/prompt": {
      const text = params.prompt[0].text;
      fs.appendFileSync("prompts", JSON.stringify(text) + "\\n");
      const reminder = "\\n\\n<system-reminder>Session ID: " + sessionId + "</system-reminder>";
      const prompt = text.endsWith(reminder) ? text.slice(0, -reminder.length) : text;
      if (process.env.TEST_AGY_TURN) {
        const { step, payload, report, stopReason } = JSON.parse(process.env.TEST_AGY_TURN);
        if (step) {
          const { DatabaseSync } = require("node:sqlite");
          const { join } = require("node:path");
          const directory = join(process.env.HOME, ".gemini", "antigravity-cli", "conversations");
          fs.mkdirSync(directory, { recursive: true });
          const db = new DatabaseSync(join(directory, sessionId + ".db"));
          db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
          db.prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)").run(step, Buffer.from(payload));
          db.close();
        }
        update(report);
        result(id, {stopReason: stopReason ?? "end_turn"});
      } else if (prompt === "report model") {
        update(model);
        result(id, {stopReason: "end_turn"});
      } else if (prompt === "steer") {
        if (active && process.env.TEST_AGY_VERSION === "1.5.14") {
          send({id, error: {code: -32603, message: "The running prompt is waiting for a permission or question answer"}});
          result(active, {stopReason: "end_turn"});
          active = undefined;
          break;
        }
        if (active) result(active, {stopReason: "end_turn"});
        update(active ? "steered before completion" : "ran after completion");
        result(id, {stopReason: "end_turn"});
      } else if (prompt === "hold" || prompt === "cancel") {
        active = id;
        if (process.env.TEST_AGY_VERSION === "1.4.9" && prompt === "hold") {
          setTimeout(() => {result(id, {stopReason: "end_turn"}); active = undefined;}, 30);
        }
      } else {
        active = id;
        send({id: "permission", method: "session/request_permission", params: {
          toolCall: {kind:"execute",rawInput:{command:"uname -s"}},
          sessionId, options: [{optionId: "allow", kind: "allow_once"}, {optionId: "deny", kind: "reject_once"}]
        }});
      }
      break;
    }
    case "session/cancel":
      fs.writeFileSync("cancelled", "yes");
      result(active, {stopReason: "cancelled"});
      break;
    case "session/close":
      fs.writeFileSync("closed", "yes");
      result(id);
      break;
    default:
      if (id === "permission") {
        if (response.outcome.optionId === "allow") update("Linux");
        result(active, {stopReason: "end_turn"});
      }
  }
});
`;

async function withFakeAgy(
  run: (cwd: string, env: NodeJS.ProcessEnv) => Promise<void>,
  version = "1.5.15",
) {
  const cwd = await mkdtemp(join(tmpdir(), "letta-antigravity-test-"));
  const configDir = process.env.LETTA_CONFIG_DIR;
  try {
    process.env.LETTA_CONFIG_DIR = cwd;
    await writeFile(join(cwd, "agy"), fixture, { mode: 0o755 });
    await run(cwd, {
      HOME: cwd,
      PATH: `${cwd}:${process.env.PATH}`,
      TEST_AGY_VERSION: version,
    });
  } finally {
    if (configDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = configDir;
    await rm(cwd, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "fails an ACP refusal without a native session log",
  async () =>
    withFakeAgy(async (cwd, env) => {
      env.TEST_AGY_TURN = JSON.stringify({
        stopReason: "refusal",
        report: "Quota exceeded",
      });
      const result = await runAntigravityTurn(
        { cwd, parentAgentId: "owner", prompt: "continue" },
        env,
        {},
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("Quota exceeded");
    }),
);

const errorBanner = "⚠ Agent execution terminated due to error.";
for (const [payload, expected] of [
  [
    "Error 400, Message: API key not valid., Status: INVALID_ARGUMENT, Details: []",
    "API key not valid",
  ],
  ["NOT_FOUND (code 404): Model unavailable", "Model unavailable"],
  ["reason:QUOTA_EXHAUSTED", "Antigravity quota"],
  ['{"reason":"VALIDATION_REQUIRED"}', "Verify your Google account"],
  ["stream reading error: unexpected EOF", "network issue"],
  ["request failed: stream idle timeout", "timed out"],
] as const) {
  test.skipIf(process.platform === "win32")(
    `reports the terminal Antigravity error behind end_turn: ${expected}`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        env.TEST_AGY_TURN = JSON.stringify({
          step: 17,
          payload: `\u0001${payload}\n`,
          report: errorBanner,
        });
        const result = await runAntigravityTurn(
          { cwd, parentAgentId: "owner", prompt: "continue" },
          env,
          {},
        );
        expect(result.success).toBe(false);
        expect(result.error).toContain(expected);
      }),
  );
}

test.skipIf(process.platform === "win32")(
  "ignores earlier error steps and a planner response quoting an error",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const resumeSessionId = randomUUID();
      const directory = join(
        cwd,
        ".gemini",
        "antigravity-cli",
        "conversations",
      );
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `${resumeSessionId}.db`), "");
      persistNativeSessionOwner("antigravity", resumeSessionId, {
        agentId: "owner",
        conversationId: "conversation",
      });
      const run = (step?: number) =>
        runAntigravityTurn(
          { cwd, parentAgentId: "owner", prompt: "continue", resumeSessionId },
          {
            ...env,
            TEST_AGY_TURN: JSON.stringify({
              step,
              payload: errorBanner,
              report: errorBanner,
            }),
          },
          {},
        );
      expect((await run(17)).error).toBe(errorBanner);
      expect((await run()).success).toBe(true);
      const quoted = await run(15);
      expect(quoted.success).toBe(true);
      expect(quoted.report).toBe(errorBanner);
    }),
);

test.skipIf(process.platform === "win32")(
  "answers server permission requests according to parent policy",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const run = () =>
        runAntigravityTurn(
          { cwd, parentAgentId: "owner", prompt: "Run uname -s" },
          env,
          {},
        );
      const denied = await runWithRuntimeContext(
        { permissionMode: "standard" },
        run,
      );
      expect(denied.success).toBe(false);
      expect(denied.error).toContain("permission denied");
      const allowed = await runWithRuntimeContext(
        { permissionMode: "unrestricted" },
        run,
      );
      expect(allowed.success).toBe(true);
      expect(allowed.report).toBe("Linux");
      await updateCommandPolicy([{ command: "uname", description: null }]);
      const blocked = await runWithRuntimeContext(
        { permissionMode: "unrestricted" },
        run,
      );
      expect(blocked.success).toBe(false);
      expect(blocked.error).toContain("permission denied");
    }),
);

for (const version of ["1.5.15", "1.5.14", "1.4.9"]) {
  test.skipIf(process.platform === "win32")(
    `serializes prompts according to ACP steering support in ${version}`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        const receipts: { mode: "steered"; queued: boolean }[] = [];
        const result = await runAntigravityTurn(
          {
            cwd,
            parentAgentId: "owner",
            prompt: "hold",
            onStarted: (id) => {
              const receipt = sendAntigravityMessage(
                {
                  cwd,
                  prompt: "steer",
                  parentAgentId: "owner",
                  resumeSessionId: id.slice("antigravity_".length),
                },
                env,
                {},
              );
              if (receipt.mode === "steered") receipts.push(receipt);
            },
          },
          env,
          {},
        );
        expect(result.success, result.error).toBe(true);
        const queued = version === "1.4.9";
        expect(receipts).toEqual([{ mode: "steered", queued }]);
        const prompts = (await readFile(join(cwd, "prompts"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(prompts[0]).toBe(
          `hold\n\n<system-reminder>Session ID: ${result.runtimeSessionId}</system-reminder>`,
        );
        expect(prompts.slice(1)).toEqual(
          version === "1.5.14" ? ["steer", "steer"] : ["steer"],
        );
        expect(result.report).toBe(
          version === "1.5.15"
            ? "steered before completion"
            : "ran after completion",
        );
      }, version),
  );
}

test.skipIf(process.platform === "win32")(
  "cancels the prompt before closing the server and reclaims its temp directory",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const skill = join(cwd, "agents/owner/memory/skills/probe");
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "fixture contents");
      const controller = new AbortController();
      const result = await runAntigravityTurn(
        {
          cwd,
          parentAgentId: "owner",
          prompt: "cancel",
          signal: controller.signal,
          onStarted: () => controller.abort(),
        },
        { ...env, LETTA_CONFIG_DIR: cwd },
        {},
      );
      expect(result.success).toBe(false);
      expect(await readFile(join(cwd, "cancelled"), "utf8")).toBe("yes");
      expect(await readFile(join(cwd, "closed"), "utf8")).toBe("yes");
      const temp = await readFile(join(cwd, "temp-path"), "utf8");
      await expect(stat(temp)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(join(cwd, "contents-probe"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        stat(join(cwd, "contents-video-generation")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(
        "fixture contents",
      );
    }),
);

test.skipIf(process.platform === "win32")(
  "local Antigravity Handoff stages the named parent and bundled skills only",
  async () =>
    withFakeAgy(async (cwd, env) => {
      for (const name of ["probe", "other-probe"]) {
        const dir = join(cwd, "agents", "owner", "memory", "skills", name);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "SKILL.md"),
          `---\nname: ${name}\n---\nUse ${name}.`,
        );
      }
      const originalPath = process.env.PATH;
      const originalVersion = process.env.TEST_AGY_VERSION;
      const external = process.env.LETTA_EXTERNAL_SKILLS_DIRECTORY;
      try {
        process.env.PATH = env.PATH;
        process.env.TEST_AGY_VERSION = env.TEST_AGY_VERSION;
        process.env.LETTA_EXTERNAL_SKILLS_DIRECTORY = join(cwd, "external");
        const receipt = await runWithRuntimeContext(
          {
            agentId: "owner",
            conversationId: "conversation",
            workingDirectory: cwd,
            permissionMode: "unrestricted",
          },
          () =>
            handoff({
              computer: "local",
              harness: "antigravity",
              description: "Use selected guides",
              prompt: "Use the selected guides",
              fork_context: false,
              mcp: { inherit: false },
              skills: ["probe", "video-generation"],
            }),
        );
        expect(receipt.status, receipt.content).toBe("success");
        const taskId = receipt.content.match(/task ID: (\S+)/)?.[1];
        if (!taskId) throw new Error(receipt.content);
        const task = backgroundTasks.get(taskId);
        await task?.completion;
        expect(task?.status).toBe("completed");
        backgroundTasks.delete(taskId);
        expect(await readFile(join(cwd, "contents-probe"), "utf8")).toContain(
          "Use probe.",
        );
        expect(
          await readFile(join(cwd, "contents-video-generation"), "utf8"),
        ).toContain("name: video-generation");
        await expect(
          stat(join(cwd, "contents-other-probe")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          stat(join(cwd, "contents-speech-generation")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        const stagedSkill = await readFile(join(cwd, "skill-probe"), "utf8");
        await expect(stat(stagedSkill)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        if (originalVersion === undefined) delete process.env.TEST_AGY_VERSION;
        else process.env.TEST_AGY_VERSION = originalVersion;
        if (external === undefined)
          delete process.env.LETTA_EXTERNAL_SKILLS_DIRECTORY;
        else process.env.LETTA_EXTERNAL_SKILLS_DIRECTORY = external;
      }
    }),
);

for (const {
  label,
  currentValue,
  grouped,
  explicitModel,
  resume,
  verifyColdResume,
  expectedModel,
} of [
  {
    label: "selects the first model and restores it on a cold resume",
    verifyColdResume: true,
    currentValue: "gemini-3.1-pro",
    expectedModel: "gemini-4-neon",
  },
  {
    label: "keeps the first model when it is already selected",
    currentValue: "gemini-4-neon",
    expectedModel: "gemini-4-neon",
  },
  {
    label: "selects the first non-empty model from grouped options",
    currentValue: "gemini-3.1-pro",
    grouped: true,
    expectedModel: "gemini-4-neon",
  },
  {
    label: "honors an explicit model",
    currentValue: "gemini-3.1-pro",
    explicitModel: "gemini-4-carbon",
    expectedModel: "gemini-4-carbon",
  },
  {
    label: "preserves the model of a resumed session without a saved model",
    currentValue: "gemini-3.1-pro",
    resume: true,
    expectedModel: "gemini-3.1-pro",
  },
]) {
  test.skipIf(process.platform === "win32")(label, async () =>
    withFakeAgy(async (cwd, env) => {
      const models = [
        { value: "" },
        { value: "gemini-4-neon" },
        { value: "gemini-4-carbon" },
        { value: "gemini-3.1-pro" },
      ];
      env.TEST_AGY_MODEL_CONFIG = JSON.stringify({
        id: "model",
        category: "model",
        type: "select",
        currentValue,
        options: grouped ? [{ options: models }] : models.slice(1),
      });
      const resumeSessionId = resume ? randomUUID() : undefined;
      if (resumeSessionId)
        persistNativeSessionOwner("antigravity", resumeSessionId, {
          agentId: "owner",
          conversationId: "conversation",
        });
      const options = { cwd, parentAgentId: "owner", prompt: "report model" };
      const result = await runAntigravityTurn(
        { ...options, model: explicitModel, resumeSessionId },
        env,
        {},
      );
      expect(result.success, result.error).toBe(true);
      expect(result.report).toBe(expectedModel);
      if (verifyColdResume) {
        expect(result.runtimeSessionId).toBeDefined();
        const resumed = await runAntigravityTurn(
          { ...options, resumeSessionId: result.runtimeSessionId },
          env,
          {},
        );
        expect(resumed.success, resumed.error).toBe(true);
        expect(resumed.report).toBe(expectedModel);
      }
    }),
  );
}

test.skipIf(process.platform === "win32")(
  "selects an explicit grouped model through config options when legacy models also list it",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const model = "gemini-2.5-pro";
      env.TEST_AGY_MODEL_CONFIG = JSON.stringify({
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-2.5-flash",
        options: [{ options: [{ value: model }] }],
      });
      env.TEST_AGY_LEGACY_MODELS = JSON.stringify([{ modelId: model }]);
      const result = await runAntigravityTurn(
        { cwd, parentAgentId: "owner", prompt: "report model", model },
        env,
        {},
      );
      expect(result.success, result.error).toBe(true);
      expect(result.report).toBe(model);
      expect(await readFile(join(cwd, "model-method"), "utf8")).toBe(
        "session/set_config_option",
      );
    }),
);

for (const { authMethod, apiKey, modelOptions } of [
  {
    authMethod: "gemini-api-key",
    apiKey: "test-api-key",
    modelOptions: [
      { options: [{ value: "" }, { value: "gemini-2.5-flash" }] },
      { options: [{ value: "gemini-2.5-pro" }] },
    ],
  },
  {
    authMethod: "oauth-personal",
    apiKey: undefined,
    modelOptions: [{ value: "gemini-2.5-flash" }, { value: "gemini-2.5-pro" }],
  },
]) {
  test.skipIf(process.platform === "win32")(
    `reports the models ACP offers when it rejects an explicit model under ${authMethod}`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        env.TEST_AGY_MODEL_CONFIG = JSON.stringify({
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gemini-2.5-flash",
          options: modelOptions,
        });
        env.TEST_AGY_LEGACY_MODELS = JSON.stringify([
          { modelId: "gemini-2.5-flash-lite" },
        ]);
        const result = await runAntigravityTurn(
          {
            cwd,
            parentAgentId: "owner",
            prompt: "report model",
            model: "unavailable-model",
          },
          apiKey ? { ...env, GEMINI_API_KEY: apiKey } : env,
          {},
        );
        expect(result.success).toBe(false);
        expect(result.error).toBe(
          `Antigravity rejected model "unavailable-model" (auth: ${authMethod}; available models: gemini-2.5-flash, gemini-2.5-pro): Unknown model ID: unavailable-model`,
        );
      }),
  );
}
