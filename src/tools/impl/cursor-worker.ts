import { mkdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  Agent,
  type AgentOptions,
  Cursor,
  JsonlLocalAgentStore,
  type McpServerConfig,
  type ModelListItem,
  type Run,
  type RunResult,
} from "@cursor/sdk";

import { getMcpRelayEnv } from "@/utils/mcp-relay-env";
import { type CursorProgressEvent, createCursorTools } from "./cursor-progress";
import { resolveCursorReasoningParams } from "./cursor-reasoning-param";
import { isCursorModelRejection, retryCursorStart } from "./cursor-start-retry";
import {
  resolveExternalCodingAgentSkillRoots,
  stageExternalSkillWorkspaces,
} from "./external-skill-workspaces";

export interface CursorWorkerStart {
  type: "start";
  sessionId: string;
  stateDir: string;
  resume: boolean;
  unrestricted: boolean;
  trusted: boolean;
  cwd: string;
  cloudSkillRepositories?: string[];
  forwardedSkillRoot?: string;
  model: string;
  reasoningEffort?: string;
  reminder?: string;
  mcpServers: Record<string, Extract<McpServerConfig, { command: string }>>;
  prompt: string;
  name?: string;
}

export type CursorWorkerEvent =
  | { type: "started"; sessionId: string }
  | CursorProgressEvent
  | { type: "ready" | "ended" | "compacted" }
  | { type: "steer"; id: number; delivered: boolean; error?: string }
  | { type: "result"; result: RunResult }
  | { type: "models"; models: ModelListItem[] }
  | { type: "error"; error: string };

function emit(event: CursorWorkerEvent): void {
  process.stdout.write(`letta-cursor:${JSON.stringify(event)}\n`);
}

let run: Run | undefined;
let cancelled = false;
let started = false;
let canReplay = true;
const steering = new Set<Promise<void>>();
const input = createInterface({ input: process.stdin });

async function cancel(): Promise<void> {
  cancelled = true;
  await run?.cancel().catch(() => undefined);
}

async function start(command: CursorWorkerStart): Promise<void> {
  await mkdir(command.stateDir, { recursive: true, mode: 0o700 });
  const configPath = join(command.stateDir, "config.json");
  const {
    cwd,
    model: modelId,
    reasoningEffort: effort,
    cloudSkillRepositories,
  } = command;
  if (!command.resume) {
    await writeFile(
      configPath,
      JSON.stringify({
        cwd,
        model: modelId,
        reasoningEffort: effort,
        cloudSkillRepositories,
      }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
  }
  const sandbox =
    !command.unrestricted ||
    !!(await stat(join(homedir(), ".cursor", "sandbox.json")).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    }));
  const loadProject = !sandbox && command.trusted;
  const skillRoots = loadProject
    ? resolveExternalCodingAgentSkillRoots(
        cwd,
        cloudSkillRepositories,
        process.env,
        "cursor",
      )
    : [];
  if (command.forwardedSkillRoot)
    skillRoots.unshift(command.forwardedSkillRoot);
  await using skills = await stageExternalSkillWorkspaces(
    skillRoots,
    ".cursor",
  );
  const params = await resolveCursorReasoningParams(modelId, effort, () =>
    Cursor.models.list({ apiKey: process.env.CURSOR_API_KEY }),
  );
  const mcpServers = Object.fromEntries(
    Object.entries(command.mcpServers).map(([name, config]) => [
      name,
      { ...config, env: getMcpRelayEnv(process.env, config.env) },
    ]),
  );
  const options: AgentOptions = {
    apiKey: process.env.CURSOR_API_KEY,
    model: { id: modelId, params },
    tools: [
      "shell",
      "read",
      "edit",
      "grep",
      "glob",
      "ls",
      "web_search_tool_call",
      "web_fetch_tool_call",
      ...(Object.keys(mcpServers).length ? ["mcp" as const] : []),
    ],
    local: {
      cwd,
      dirs: skills.directories,
      store: new JsonlLocalAgentStore(join(command.stateDir, "store")),
      settingSources: loadProject ? ["project"] : [],
      sandboxOptions: { enabled: sandbox },
      autoReview: sandbox,
      enableAgentRetries: true,
    },
  };
  await using agent = command.resume
    ? await Agent.resume(`agent-${command.sessionId}`, options)
    : await Agent.create({
        ...options,
        agentId: `agent-${command.sessionId}`,
        ...(command.name ? { name: command.name } : {}),
      });
  if (cancelled) throw new Error("Cursor startup cancelled");
  const tool = createCursorTools(emit);
  let notified = false;
  const notifyStarted = () => {
    if (notified) return;
    notified = true;
    emit({ type: "started", sessionId: command.sessionId });
  };
  const result = await retryCursorStart(
    async () => {
      if (cancelled) throw new Error("Cursor startup cancelled");
      run = await agent.send(
        [command.reminder, command.prompt].filter(Boolean).join("\n\n"),
        {
          mcpServers,
          onDelta: ({ update }) => {
            if (update.type === "summary-completed")
              emit({ type: "compacted" });
            if (
              update.type === "tool-call-started" ||
              update.type === "tool-call-completed" ||
              update.type === "text-delta" ||
              update.type === "thinking-delta"
            )
              canReplay = false;
          },
        },
      );
      if (cancelled) {
        await cancel();
        throw new Error("Cursor startup cancelled");
      }
      emit({ type: "ready" });
      if (effort === undefined) notifyStarted();
      for await (const event of run.stream()) {
        if (
          event.type === "assistant" ||
          event.type === "thinking" ||
          event.type === "tool_call"
        ) {
          canReplay = false;
          notifyStarted();
        }
        if (event.type === "assistant") {
          for (const part of event.message.content)
            if (part.type === "text") emit({ type: "text", text: part.text });
        } else if (event.type === "thinking") {
          emit({ type: "reasoning", text: event.text });
        }
        if (event.type === "tool_call") tool(event);
      }
      const result = await run.wait();
      run = undefined;
      emit({ type: "ended" });
      if (result.status === "finished") notifyStarted();
      if (result.status !== "finished" && result.error) {
        const error = new Error(result.error.message);
        if (isCursorModelRejection(error)) throw error;
      }
      return result;
    },
    () => !cancelled && canReplay && !run,
  );
  await Promise.all(steering);
  emit({ type: "result", result });
}

input.on("line", (line) => {
  const command = JSON.parse(line) as
    | CursorWorkerStart
    | { type: "models" }
    | { type: "steer"; id: number; prompt: string };
  if ((command.type === "start" || command.type === "models") && !started) {
    started = true;
    void (
      command.type === "models"
        ? Cursor.models
            .list({ apiKey: process.env.CURSOR_API_KEY })
            .then((models) => emit({ type: "models", models }))
        : start(command)
    )
      .catch(async (error: unknown) => {
        await cancel();
        emit({
          type: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        input.close();
        process.stdout.write("", () => process.exit(0));
      });
  } else if (command.type === "steer") {
    const pending = (async () => {
      try {
        if (cancelled || !run?.steer || run.status !== "running") {
          emit({ type: "steer", id: command.id, delivered: false });
          return;
        }
        canReplay = false;
        const outcome = await run.steer(command.prompt);
        emit({
          type: "steer",
          id: command.id,
          delivered: outcome === "complete_delivered",
        });
      } catch (error) {
        emit({
          type: "steer",
          id: command.id,
          delivered: false,
          error: String(error),
        });
      }
    })();
    steering.add(pending);
    void pending.finally(() => steering.delete(pending));
  }
});
process.on("SIGINT", () => void cancel());
process.on("SIGTERM", () => void cancel());
input.on("close", () => {
  void cancel();
});
