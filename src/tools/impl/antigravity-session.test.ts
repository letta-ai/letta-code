import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  watch,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import {
  clearAllSubagents,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { updateCommandPolicy } from "@/permissions/org-command-policy";
import { runWithRuntimeContext } from "@/runtime-context";
import { handleSubagentStopCommand } from "@/websocket/listener/commands/subagent-control";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createConversationRuntime } from "@/websocket/listener/runtime";
import { listAntigravityModels } from "./antigravity-acp";
import {
  hasActiveAntigravityTurn,
  runAntigravityTurn,
  sendAntigravityMessage,
} from "./antigravity-session";
import { persistNativeSessionOwner } from "./native-session-owner";
import { backgroundTasks } from "./process_manager";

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
let effort;
let thinking = JSON.parse(process.env.TEST_AGY_THINKING ?? "null");
const setModel = (id, method, value, offeredModels) => {
  if (value === model) {
    send({id, error: {code: -32602, message: "Model is already selected"}});
  } else if (offeredModels && !offeredModels.includes(value)) {
    send({id, error: {code: -32602, message: "Unknown model ID: " + value}});
  } else {
    model = value;
    fs.writeFileSync("model-method", method);
    thinking = JSON.parse(process.env.TEST_AGY_MODEL_THINKING ?? "null");
    result(id, thinking ? {configOptions: [modelConfig, thinking]} : {});
  }
};
lines.on("line", (line) => {
  const {id, method, params, result: response} = JSON.parse(line);
  if (method && method === process.env.TEST_AGY_BLOCK) {
    fs.writeFileSync("blocked", method);
    return;
  }
  switch (method) {
    case "initialize":
      fs.writeFileSync("temp-path", process.env.TMPDIR);
      for (let index = 3; process.argv[index] === "--add-dir"; index += 2) {
        const dir = process.argv[index + 1];
        const join = require("node:path").join;
        for (const name of ["probe", "video-generation"]) {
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
      if (process.env.TEST_AGY_REQUIRE_CLOSED && !fs.existsSync("closed")) {
        send({id, error: {code: -32603, message: "still closing"}});
        break;
      }
      sessionId = params.sessionId;
    case "session/new": {
      const configOptions = thinking ? [thinking] : [];
      if (modelConfig) configOptions.push(modelConfig);
      result(id, {sessionId, configOptions, models: legacyModels && {availableModels: legacyModels}});
      break;
    }
    case "session/set_config_option":
      if (modelConfig && params.configId === modelConfig.id && params.sessionId === sessionId) {
        setModel(id, method, params.value, configModelIds);
        break;
      }
      if (params.configId === (thinking?.id ?? "thought_level") && params.value === "future-level") {
        effort = params.value;
        result(id);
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
      } else if (prompt === "report effort") {
        update(effort);
        result(id, {stopReason: "end_turn"});
      } else if (prompt === "report model") {
        update(model);
        result(id, {stopReason: "end_turn"});
      } else if (prompt === "crash") {
        update("partial");
        process.stderr.write("diagnostic");
        process.exitCode = 17;
        process.stdin.destroy();
      } else if (prompt === "fail" || prompt === "first") {
        update("original");
        if (prompt === "fail") send({id, error: {code: -32603, message: "prompt failed"}});
        else result(id, {stopReason: "end_turn"});
      } else if (prompt === "refuse steer") {
        result(active, {stopReason: "end_turn"});
        result(id, {stopReason: "refusal"});
        active = undefined;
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
        update("ready");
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

for (const method of ["initialize", "session/set_model"]) {
  test.skipIf(process.platform === "win32")(
    `cancels a pending ${method} RPC during resume`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        const resumeSessionId = randomUUID();
        persistNativeSessionOwner("antigravity", resumeSessionId, {
          agentId: "owner",
          conversationId: "conv",
        });
        const controller = new AbortController();
        const blocked = (async () => {
          for await (const event of watch(cwd))
            if (event.filename === "blocked") return;
        })();
        const turn = runAntigravityTurn(
          {
            cwd,
            parentAgentId: "owner",
            prompt: "first",
            model: "test",
            signal: controller.signal,
            resumeSessionId,
          },
          { ...env, TEST_AGY_BLOCK: method },
          {},
        );
        await blocked;
        const queued = sendAntigravityMessage(
          { cwd, parentAgentId: "owner", prompt: "steer", resumeSessionId },
          env,
          {},
        );
        controller.abort(new Error("cancel startup"));
        expect(await turn).toMatchObject({
          success: false,
          error: "cancel startup",
          runtimeSessionId: resumeSessionId,
        });
        expect(await queued.completion).toMatchObject({
          success: false,
          error: "cancel startup",
        });
        expect(hasActiveAntigravityTurn("owner", resumeSessionId)).toBe(false);
      }),
  );
}

for (const tracked of [false, true]) {
  test.skipIf(process.platform === "win32")(
    `confirms native shutdown before acknowledging stop (tracked: ${tracked})`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        const runtime = { agent_id: "owner", conversation_id: "conv" };
        const parent = createConversationRuntime(
          createRuntime(),
          runtime.agent_id,
          runtime.conversation_id,
        );
        const options = {
          cwd,
          parentAgentId: "owner",
          parentConversationId: "conv",
        };
        const started = Promise.withResolvers<string>();
        const controller = new AbortController();
        const turn = runAntigravityTurn(
          {
            ...options,
            prompt: "hold",
            signal: controller.signal,
            onStarted: started.resolve,
          },
          env,
          {},
        );
        try {
          const agent_id = await started.promise;
          const resumeSessionId = agent_id.slice("antigravity_".length);
          expect(hasActiveAntigravityTurn("owner", resumeSessionId)).toBe(true);
          expect(hasActiveAntigravityTurn("other", resumeSessionId)).toBe(
            false,
          );
          if (tracked) {
            registerSubagent(
              "child",
              "antigravity",
              "Work",
              "call",
              true,
              false,
              { agentId: "owner", conversationId: "conv" },
            );
            updateSubagent("child", { agentId: agent_id, status: "running" });
            backgroundTasks.set("task", {
              description: "Work",
              subagentType: "antigravity",
              subagentId: "child",
              status: "running",
              startTime: new Date(),
              outputFile: join(cwd, "out"),
              abortController: new AbortController(),
              completion: turn.then(() => {}),
            });
          }
          const stopped = handleSubagentStopCommand(
            {
              type: "subagent_stop",
              request_id: randomUUID(),
              runtime,
              agent_id,
              worker_session_id: agent_id,
            },
            parent,
          );
          expect(hasActiveAntigravityTurn("owner", resumeSessionId)).toBe(
            false,
          );
          const resumed =
            !tracked &&
            sendAntigravityMessage(
              { ...options, resumeSessionId, prompt: "first" },
              { ...env, TEST_AGY_REQUIRE_CLOSED: "1" },
              {},
            );
          expect(await stopped).toMatchObject({
            success: true,
            stopped: true,
            cleanup_confirmed: true,
          });
          expect(await readFile(join(cwd, "cancelled"), "utf8")).toBe("yes");
          expect(await readFile(join(cwd, "closed"), "utf8")).toBe("yes");
          expect((await turn).success).toBe(false);
          if (resumed) {
            expect(resumed.mode).toBe("resumed");
            expect(await resumed.completion).toMatchObject({
              success: true,
              report: "original",
              runtimeSessionId: resumeSessionId,
            });
          }
        } finally {
          controller.abort();
          await turn;
          backgroundTasks.clear();
          clearAllSubagents();
        }
      }),
  );
}

for (const prompt of ["first", "fail", "crash"]) {
  test.skipIf(process.platform === "win32")(
    `settles early follow-ups and preserves the report after ${prompt}`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        let receipt: ReturnType<typeof sendAntigravityMessage> | undefined;
        let sessionId = "";
        const options = { cwd, parentAgentId: "owner" };
        const result = await runAntigravityTurn(
          {
            ...options,
            prompt,
            onStarted: (id) => {
              sessionId = id.slice("antigravity_".length);
              receipt = sendAntigravityMessage(
                { ...options, resumeSessionId: sessionId, prompt: "steer" },
                env,
                {},
              );
            },
          },
          env,
          {},
        );
        expect(receipt).toMatchObject({ mode: "steered", queued: true });
        expect(result.runtimeSessionId).toBe(sessionId);
        expect(result.success).toBe(prompt === "first");
        if (prompt === "crash") {
          expect(result.report).toBe("partial");
          expect(result.error).toContain("17");
          expect(result.error).toContain("diagnostic");
          expect(await receipt?.completion).toMatchObject({ success: false });
        } else {
          expect(result.report).toBe("original\n\nran after completion");
          if (prompt === "fail")
            expect(result.error).toContain("prompt failed");
          expect(await receipt?.completion).toMatchObject({
            success: true,
            report: "ran after completion",
          });
        }
      }),
  );
}

test.skipIf(process.platform === "win32")(
  "a refused live steer does not fail a completed prompt or drop the next follow-up",
  async () =>
    withFakeAgy(async (cwd, env) => {
      const options = { cwd, parentAgentId: "owner" };
      let resumeSessionId = "";
      const receipts: ReturnType<typeof sendAntigravityMessage>[] = [];
      const result = await runAntigravityTurn(
        {
          ...options,
          prompt: "hold",
          onStarted: (id) => {
            resumeSessionId = id.slice("antigravity_".length);
          },
          onText: (text) => {
            if (text !== "ready") return;
            for (const prompt of ["refuse steer", "steer"])
              receipts.push(
                sendAntigravityMessage(
                  { ...options, resumeSessionId, prompt },
                  env,
                  {},
                ),
              );
          },
        },
        env,
        {},
      );
      expect(result.success, result.error).toBe(true);
      expect(result.report).toContain("ready");
      expect(result.report).toContain("ran after completion");
      expect(await receipts[0]?.completion).toMatchObject({ success: false });
      expect(await receipts[1]?.completion).toMatchObject({ success: true });
    }),
);

for (const version of ["1.5.15", "1.5.14", "1.4.9"]) {
  test.skipIf(process.platform === "win32")(
    `serializes prompts according to ACP steering support in ${version}`,
    async () =>
      withFakeAgy(async (cwd, env) => {
        let agentId = "";
        const receipts: { mode: "steered"; queued: boolean }[] = [];
        const result = await runAntigravityTurn(
          {
            cwd,
            parentAgentId: "owner",
            prompt: "hold",
            onStarted: (id) => {
              agentId = id;
            },
            onText: (text) => {
              if (text !== "ready") return;
              const receipt = sendAntigravityMessage(
                {
                  cwd,
                  prompt: "steer",
                  parentAgentId: "owner",
                  resumeSessionId: agentId.slice("antigravity_".length),
                },
                env,
                {},
              );
              if (receipt.mode === "steered")
                receipts.push({ mode: receipt.mode, queued: receipt.queued });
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
            ? "readysteered before completion"
            : "ready\n\nran after completion",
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
      expect(await readFile(join(cwd, "contents-probe"), "utf8")).toBe(
        "fixture contents",
      );
      const sharedSkill = join(
        getSharedBuiltinSkillsDir(),
        "video-generation",
        "SKILL.md",
      );
      expect(
        await readFile(join(cwd, "contents-video-generation"), "utf8"),
      ).toBe(await readFile(sharedSkill, "utf8"));
      const stagedSkill = await readFile(join(cwd, "skill-probe"), "utf8");
      await expect(stat(stagedSkill)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(skill, "SKILL.md"), "utf8")).toBe(
        "fixture contents",
      );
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
    label: "does not reselect the current explicit model",
    currentValue: "gemini-2.5-pro",
    explicitModel: "gemini-2.5-pro",
    expectedModel: "gemini-2.5-pro",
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
  "lets ACP decide an effort when the catalog omits thinking options",
  async () =>
    withFakeAgy(async (cwd, env) => {
      env.TEST_AGY_LEGACY_MODELS = JSON.stringify([
        { modelId: "legacy", name: "Legacy" },
      ]);
      expect(await listAntigravityModels(cwd, env)).toMatchObject([
        { id: "legacy", displayName: "Legacy" },
      ]);
      const options = { cwd, parentAgentId: "owner", prompt: "report effort" };
      const result = await runAntigravityTurn(
        { ...options, reasoningEffort: "future-level" },
        env,
        {},
      );
      expect(result.success, result.error).toBe(true);
      expect(result.report).toBe("future-level");
      const rejected = await runAntigravityTurn(
        { ...options, reasoningEffort: "invalid" },
        env,
        {},
      );
      expect(rejected.success).toBe(false);
      expect(rejected.error).toContain("Thinking level invalid is not offered");
    }),
);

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
        options: [
          { options: [{ value: model }, { value: "gemini-2.5-flash" }] },
        ],
      });
      env.TEST_AGY_LEGACY_MODELS = JSON.stringify([{ modelId: model }]);
      env.TEST_AGY_THINKING = JSON.stringify({
        id: "old",
        category: "thought_level",
        type: "select",
        options: [{ options: [{ value: "low" }] }],
      });
      const listed = await listAntigravityModels(cwd, env);
      expect(listed[0]?.supportedEffortLevels).toBeUndefined();
      expect(listed[1]?.supportedEffortLevels).toEqual(["low"]);
      env.TEST_AGY_MODEL_THINKING = JSON.stringify({
        id: "new-level",
        category: "thought_level",
        type: "select",
        options: [{ value: "future-level" }],
      });
      const result = await runAntigravityTurn(
        {
          cwd,
          parentAgentId: "owner",
          prompt: "report model",
          model,
          reasoningEffort: "future-level",
        },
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
