import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = `#!/usr/bin/env node
let sessionId = require("node:crypto").randomUUID();
const fs = require("node:fs");
const lines = require("node:readline").createInterface({input: process.stdin});
const send = (message) => console.log(JSON.stringify({jsonrpc: "2.0", ...message}));
const result = (id, value = {}) => send({id, result: value});
const update = (text, messageId) => send({method: "session/update", params: {sessionId, update: {
  sessionUpdate: "agent_message_chunk", messageId, content: {type: "text", text}
}}});
let active;
const event = (update, _meta) => send({method:"session/update", params: {sessionId, update, _meta}});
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
        for (const name of ["probe", "other-probe", "video-generation", "speech-generation"]) {
          const skill = join(dir, ".agents", "skills", name, "SKILL.md");
          if (fs.existsSync(skill)) {
            fs.writeFileSync("skill-" + name, skill);
            fs.writeFileSync("contents-" + name, fs.readFileSync(skill));
          }
        }
      }
      result(id, {
        agentInfo: {version: process.env.TEST_AGY_VERSION},
        protocolVersion: Number(process.env.TEST_AGY_PROTOCOL ?? 1),
        agentCapabilities: {
          promptCapabilities: {image: !!process.env.TEST_AGY_IMAGES},
          loadSession: !process.env.TEST_AGY_NO_LOAD,
          sessionCapabilities: {close: {}, resume: process.env.TEST_AGY_RESUME ? {} : undefined}
        }
      });
      break;
    case "authenticate": result(id); break;
    case "session/resume":
    case "session/load":
      if (process.env.TEST_AGY_REQUIRE_CLOSED && !fs.existsSync("closed")) {
        send({id, error: {code: -32603, message: "still closing"}});
        break;
      }
      sessionId = params.sessionId;
    case "session/new": {
      fs.writeFileSync("setup", JSON.stringify({method, ...params}));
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
      fs.writeFileSync("input",JSON.stringify(params.prompt));
      const text = params.prompt[0].text;
      fs.appendFileSync("prompts", JSON.stringify(text) + "\\n");
      const reminder = "\\n\\n<system-reminder>Session ID: " + sessionId + "</system-reminder>";
      const prompt = text.endsWith(reminder) ? text.slice(0, -reminder.length) : text;
      if (prompt === "silent") {
        active=id;
      } else if (prompt === "stalled tool") {
        active = id;
        update("partial");
        event({sessionUpdate:"tool_call", toolCallId:"a", status:"in_progress"});
        result(id, {stopReason:"end_turn"});
      } else if (prompt === "metadata") {
        event({sessionUpdate:"config_option_update",configOptions:[]});
        event({sessionUpdate:"notice",title:"Config loaded"});
        update("ready");
        result(id,{stopReason:"end_turn"});
      } else if (prompt === "background") {
        event({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"history"}},{isReplay:true});
        event({sessionUpdate:"tool_call", toolCallId:"a", status:"in_progress"});
        for (const text of ["do","ne"]) event({
          sessionUpdate:"tool_call_content_chunk", toolCallId:"a",
          content:{type:"content", content:{type:"text",text}}
        });
        update("part");
        event({sessionUpdate:"agent_message", content:[{type:"text",text:"partial"}]});
        result(id, {stopReason:"end_turn"});
        setImmediate(() => event({sessionUpdate:"tool_call_update", toolCallId:"a", status:"completed"}));
      } else if (prompt === "interrupt") {
        result(id, {stopReason:"end_turn"});
        result(active, {stopReason:"cancelled"});
      } else if (process.env.TEST_AGY_TURN) {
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
      } else if (prompt === "chunks") {
        const tool = toolCallId => event({sessionUpdate:"tool_call", toolCallId, status:"completed"});
        update("~~~js\\n");
        tool("a");
        update("ok\\n~~~");
        tool("b");
        update("a ");
        update("split-", "one");
        update("secret", "one");
        update("last", "two");
        result(id, {stopReason:"end_turn"});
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
        event({sessionUpdate:"plan", entries:[]});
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

export async function withFakeAgy(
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
