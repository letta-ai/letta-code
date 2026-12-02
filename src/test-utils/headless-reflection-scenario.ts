#!/usr/bin/env bun

import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import reflectionSubagentMd from "@/agent/subagents/builtin/reflection.md";
import { formatCapturedOutput } from "@/integration-tests/process-diagnostics";
import { createAuthenticatedCliTestEnv } from "./test-process-env";

interface Args {
  model: string;
  reflectionModel: string;
}

interface ReflectionTranscriptState {
  schema_version?: string;
  reflected_through_message_id?: string;
  total_completed_steps?: number;
  reflected_completed_steps?: number;
  steps_since_last_successful_reflection?: number;
  last_reflection_started_at?: string;
  last_reflection_succeeded_at?: string;
}

interface LiveReflectionSummary {
  code: number | null;
  signal: NodeJS.Signals | null;
  scenarioSatisfiedBeforeTermination: boolean;
  tmpRoot: string;
  agentId: string | null;
  conversationId: string | null;
  resultCount: number;
  reflectionLaunchCount: number;
  transcriptDir: string | null;
  transcriptLines: string[];
  firstPayloadText: string;
  state: ReflectionTranscriptState | null;
  stdout: string;
  stderr: string;
}

const TURN_ONE_MARKER = "LIVE_REFLECTION_TURN_ONE_MARKER";
const TURN_TWO_MARKER = "LIVE_REFLECTION_TURN_TWO_MARKER";
const DEFAULT_REFLECTION_MODEL = "gpt-5.4-mini-low";
const MAX_TURN_ATTEMPTS = 4;

export async function terminateAfterScenarioSatisfied(options: {
  waitForScenarioSatisfied: () => Promise<boolean>;
  terminate: (signal: "SIGTERM") => void;
}): Promise<boolean> {
  if (!(await options.waitForScenarioSatisfied())) return false;
  options.terminate("SIGTERM");
  return true;
}

export function isAcceptedScenarioExit(summary: {
  code: number | null;
  signal: NodeJS.Signals | null;
  scenarioSatisfiedBeforeTermination: boolean;
}): boolean {
  if (summary.signal === null) return summary.code === 0;
  return (
    summary.scenarioSatisfiedBeforeTermination &&
    summary.code === null &&
    summary.signal === "SIGTERM"
  );
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    model: "sonnet-4.6-low",
    reflectionModel: DEFAULT_REFLECTION_MODEL,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--model") {
      args.model = argv[++i] ?? args.model;
    } else if (value === "--reflection-model") {
      args.reflectionModel = argv[++i] ?? args.reflectionModel;
    } else if (value === "--help" || value === "-h") {
      console.log(
        "Usage: bun run src/test-utils/headless-reflection-scenario.ts [--model sonnet-4.6-low] [--reflection-model gpt-5.4-mini-low]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return args;
}

async function runLiveBidirectionalReflectionSmoke(
  args: Args,
): Promise<LiveReflectionSummary> {
  const tmpRoot = await mkdtemp(join(tmpdir(), "letta-live-bidir-reflection-"));
  const homeDir = join(tmpRoot, "home");
  const projectDir = join(tmpRoot, "project");
  const transcriptRoot = join(tmpRoot, "transcripts");
  await mkdir(join(homeDir, ".letta"), { recursive: true });
  await mkdir(join(homeDir, ".letta", "agents"), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(transcriptRoot, { recursive: true });

  await writeFile(
    join(homeDir, ".letta", "agents", "reflection.md"),
    reflectionSubagentMd.replace(
      "\nmodel: inherit\n",
      `\nmodel: ${args.reflectionModel}\n`,
    ),
  );

  await writeFile(
    join(homeDir, ".letta", "settings.json"),
    JSON.stringify(
      {
        tokenStreaming: false,
        sessionContextEnabled: true,
        memoryReminderInterval: 1,
        reflectionTrigger: "step-count",
        reflectionStepCount: 1,
        agents: [],
      },
      null,
      2,
    ),
  );

  try {
    return await runLiveBidirectionalCli({
      tmpRoot,
      homeDir,
      projectDir,
      transcriptRoot,
      model: args.model,
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function runLiveBidirectionalCli(paths: {
  tmpRoot: string;
  homeDir: string;
  projectDir: string;
  transcriptRoot: string;
  model: string;
}): Promise<LiveReflectionSummary> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "bun",
      [
        "run",
        "dev",
        "--new-agent",
        "--memfs",
        "--memfs-startup",
        "skip",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--reflection-trigger",
        "step-count",
        "--reflection-step-count",
        "1",
        "--no-system-info-reminder",
        "--yolo",
        "-m",
        paths.model,
      ],
      {
        cwd: process.cwd(),
        env: createAuthenticatedCliTestEnv({
          HOME: paths.homeDir,
          LETTA_TRANSCRIPT_ROOT: paths.transcriptRoot,
          USER_CWD: paths.projectDir,
          LETTA_DEBUG: "1",
          NO_COLOR: "1",
        }),
      },
    );

    let stdout = "";
    let stderr = "";
    let pendingStdout = "";
    let agentId: string | null = null;
    let conversationId: string | null = null;
    let resultCount = 0;
    let firstPayloadText = "";
    let closing = false;
    let scenarioSatisfiedBeforeTermination = false;
    let phase: "first" | "second" = "first";
    let phaseAttempt = 0;
    let sawAssistantMessage = false;
    let retryTimer: NodeJS.Timeout | null = null;

    const transcriptDir = () =>
      agentId && conversationId
        ? join(paths.transcriptRoot, agentId, conversationId)
        : null;

    const sendUser = (content: string) => {
      proc.stdin.write(
        `${JSON.stringify({ type: "user", message: { content } })}\n`,
      );
    };

    const endInput = () => {
      if (closing) return;
      closing = true;
      proc.stdin.end();
    };

    const sendCurrentTurn = () => {
      if (closing) return;
      phaseAttempt += 1;
      sawAssistantMessage = false;
      const marker = phase === "first" ? TURN_ONE_MARKER : TURN_TWO_MARKER;
      sendUser(`Return OK as your final answer. Do not use tools. ${marker}`);
    };

    const retryCurrentTurn = () => {
      if (phaseAttempt >= MAX_TURN_ATTEMPTS) {
        endInput();
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        sendCurrentTurn();
      }, 1_000);
    };

    const terminateWhenScenarioSatisfied = () => {
      if (closing) return;
      closing = true;
      void terminateAfterScenarioSatisfied({
        waitForScenarioSatisfied: () =>
          waitForReflectionState(transcriptDir, 2, 90_000),
        terminate: (signal) => {
          scenarioSatisfiedBeforeTermination = true;
          proc.kill(signal);
        },
      }).then((satisfied) => {
        if (!satisfied) proc.stdin.end();
      });
    };

    proc.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      pendingStdout += text;

      while (true) {
        const newlineIndex = pendingStdout.indexOf("\n");
        if (newlineIndex < 0) break;
        const line = pendingStdout.slice(0, newlineIndex).trim();
        pendingStdout = pendingStdout.slice(newlineIndex + 1);
        if (!line) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        agentId =
          typeof parsed.agent_id === "string" ? parsed.agent_id : agentId;
        conversationId =
          typeof parsed.conversation_id === "string"
            ? parsed.conversation_id
            : conversationId;

        if (parsed.type === "system" && parsed.subtype === "init") {
          sendCurrentTurn();
        }

        if (
          parsed.type === "message" &&
          parsed.message_type === "assistant_message"
        ) {
          sawAssistantMessage = true;
        }

        if (parsed.type === "result") {
          resultCount += 1;
          if (!sawAssistantMessage) {
            retryCurrentTurn();
          } else if (phase === "first") {
            void waitForReflectionPayload(transcriptDir, 10_000).then(
              (payload) => {
                if (!payload) {
                  endInput();
                  return;
                }
                firstPayloadText = payload;
                phase = "second";
                phaseAttempt = 0;
                sendCurrentTurn();
              },
            );
          } else {
            terminateWhenScenarioSatisfied();
          }
        }
      }
    });

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    const timeout = setTimeout(() => {
      proc.kill("SIGTERM");
      reject(
        new Error(
          `Timed out waiting for live bidirectional reflection smoke.\n${formatCapturedOutput(
            {
              stdout,
              stderr,
              extra: {
                agent_id: agentId ?? "(unknown)",
                conversation_id: conversationId ?? "(unknown)",
                result_count: resultCount,
              },
            },
          )}`,
        ),
      );
    }, 180_000);

    proc.on("close", (code, signal) => {
      clearTimeout(timeout);
      if (retryTimer) clearTimeout(retryTimer);
      void buildSummary({
        code,
        signal,
        scenarioSatisfiedBeforeTermination,
        tmpRoot: paths.tmpRoot,
        transcriptDir: transcriptDir(),
        agentId,
        conversationId,
        resultCount,
        firstPayloadText,
        stdout,
        stderr,
      })
        .then(resolve)
        .catch(reject);
    });
  });
}

async function waitForReflectionState(
  getTranscriptDir: () => string | null,
  minimumCompletedSteps: number,
  timeoutMs: number,
): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const dir = getTranscriptDir();
    const state = dir ? await readReflectionState(dir) : null;
    if (
      (state?.total_completed_steps ?? 0) >= minimumCompletedSteps &&
      state?.last_reflection_started_at
    ) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function buildSummary(args: {
  code: number | null;
  signal: NodeJS.Signals | null;
  scenarioSatisfiedBeforeTermination: boolean;
  tmpRoot: string;
  transcriptDir: string | null;
  agentId: string | null;
  conversationId: string | null;
  resultCount: number;
  firstPayloadText: string;
  stdout: string;
  stderr: string;
}): Promise<LiveReflectionSummary> {
  const state = args.transcriptDir
    ? await readReflectionState(args.transcriptDir)
    : null;
  const transcriptLines = args.transcriptDir
    ? await readTranscriptLines(args.transcriptDir)
    : [];
  return {
    code: args.code,
    signal: args.signal,
    scenarioSatisfiedBeforeTermination: args.scenarioSatisfiedBeforeTermination,
    tmpRoot: args.tmpRoot,
    agentId: args.agentId,
    conversationId: args.conversationId,
    resultCount: args.resultCount,
    reflectionLaunchCount: countOccurrences(
      args.stderr,
      "Launched reflection subagent (step-count)",
    ),
    transcriptDir: args.transcriptDir,
    transcriptLines,
    firstPayloadText: args.firstPayloadText,
    state,
    stdout: tail(args.stdout),
    stderr: tail(args.stderr),
  };
}

async function readReflectionState(
  dir: string,
): Promise<ReflectionTranscriptState | null> {
  try {
    return JSON.parse(
      await readFile(join(dir, "state.json"), "utf-8"),
    ) as ReflectionTranscriptState;
  } catch {
    return null;
  }
}

async function readTranscriptLines(dir: string): Promise<string[]> {
  try {
    return (await readFile(join(dir, "transcript.jsonl"), "utf-8"))
      .trim()
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function waitForReflectionPayload(
  getTranscriptDir: () => string | null,
  timeoutMs: number,
): Promise<string | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const dir = getTranscriptDir();
    if (dir) {
      const names = await readdir(dir).catch(() => []);
      const name = names.find(
        (name) => name.startsWith("payload-auto-") && name.endsWith(".json"),
      );
      if (name) {
        const payload = await readFile(join(dir, name), "utf-8").catch(
          () => "",
        );
        if (payload.endsWith("\n]")) return payload;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function parsePayload(payloadText: string): { roles: string[]; text: string } {
  const parsed = JSON.parse(payloadText) as Array<{
    role?: string;
    content?: unknown;
  }>;
  return {
    roles: parsed
      .map((entry) => entry.role)
      .filter((role): role is string => typeof role === "string"),
    text: JSON.stringify(parsed),
  };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    index = text.indexOf(needle, index);
    if (index === -1) return count;
    count += 1;
    index += needle.length;
  }
}

function tail(text: string): string {
  return text.split("\n").slice(-80).join("\n");
}

function formatSummary(summary: LiveReflectionSummary): string {
  return JSON.stringify(
    {
      code: summary.code,
      signal: summary.signal,
      scenarioSatisfiedBeforeTermination:
        summary.scenarioSatisfiedBeforeTermination,
      tmpRoot: summary.tmpRoot,
      agentId: summary.agentId,
      conversationId: summary.conversationId,
      resultCount: summary.resultCount,
      reflectionLaunchCount: summary.reflectionLaunchCount,
      transcriptDir: summary.transcriptDir,
      transcriptLines: summary.transcriptLines,
      state: summary.state,
      firstPayloadText: summary.firstPayloadText.slice(0, 2_000),
      stdout: summary.stdout,
      stderr: summary.stderr,
    },
    null,
    2,
  );
}

function assertTrue(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertScenario(summary: LiveReflectionSummary): void {
  const details = formatSummary(summary);
  assertTrue(
    isAcceptedScenarioExit(summary),
    `Expected a clean exit or satisfied-scenario SIGTERM.\n${details}`,
  );
  assertTrue(summary.agentId, `Missing agent id.\n${details}`);
  assertTrue(summary.conversationId, `Missing conversation id.\n${details}`);
  assertTrue(
    summary.resultCount >= 2,
    `Expected at least two turn results.\n${details}`,
  );
  assertTrue(
    summary.reflectionLaunchCount >= 1,
    `Expected reflection launch log.\n${details}`,
  );
  assertTrue(
    summary.transcriptLines.length >= 4,
    `Expected user/assistant transcript rows.\n${details}`,
  );
  assertTrue(
    summary.transcriptLines.join("\n").includes(TURN_ONE_MARKER),
    `Transcript missing first marker.\n${details}`,
  );
  assertTrue(
    summary.transcriptLines.join("\n").includes(TURN_TWO_MARKER),
    `Transcript missing second marker.\n${details}`,
  );
  assertTrue(
    summary.firstPayloadText.length > 0,
    `Expected at least one auto reflection payload.\n${details}`,
  );
  assertTrue(
    summary.state?.schema_version === "v3_assistant_steps",
    `Unexpected reflection state schema.\n${details}`,
  );
  assertTrue(
    (summary.state?.total_completed_steps ?? 0) >= 2,
    `Reflection state did not record completed steps.\n${details}`,
  );
  assertTrue(
    summary.state?.last_reflection_started_at,
    `Reflection state did not record launch timestamp.\n${details}`,
  );

  const firstPayload = parsePayload(summary.firstPayloadText);
  assertTrue(
    firstPayload.roles[0] === "meta",
    `Payload missing leading metadata record.\n${details}`,
  );
  assertTrue(
    !firstPayload.roles.includes("system"),
    `Payload unexpectedly includes a system message.\n${details}`,
  );
  assertTrue(
    firstPayload.roles.includes("user"),
    `Payload missing user message.\n${details}`,
  );
  assertTrue(
    firstPayload.roles.includes("assistant"),
    `Payload missing assistant message.\n${details}`,
  );
  assertTrue(
    firstPayload.text.includes(TURN_ONE_MARKER),
    `Payload missing first marker.\n${details}`,
  );
  assertTrue(
    !firstPayload.text.includes(TURN_TWO_MARKER),
    `Payload should not include second marker from after the launch snapshot.\n${details}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.LETTA_API_KEY) {
    console.log("SKIP: Missing env LETTA_API_KEY");
    return;
  }

  const summary = await runLiveBidirectionalReflectionSmoke(args);
  assertScenario(summary);
  console.log(
    `OK: reflection / headless / ${args.model} / reflection ${args.reflectionModel}`,
  );
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(String(error?.stack || error));
    process.exit(1);
  });
}
