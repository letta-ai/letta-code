import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { createAuthenticatedCliTestEnv } from "@/test-utils/test-process-env";
import type {
  ControlResponse,
  ErrorMessage,
  ResultMessage,
  WireMessage,
} from "@/types/protocol";
import {
  formatAttemptDiagnostics,
  formatCapturedOutput,
  summarizeRecentMessages,
} from "./process-diagnostics";

const RATE_LIMIT = /\b429\b|route_rps_rate_limit_exceeded/i;

interface BackgroundExpectation {
  toolName: string;
  resultCount: number;
  isComplete: (objects: object[]) => boolean;
}

async function runBidirectionalOnce(
  inputs: string[],
  extraArgs: string[] = [],
  timeoutMs = 180000,
  extraEnv: NodeJS.ProcessEnv = {},
  background?: BackgroundExpectation,
): Promise<object[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "bun",
      [
        "run",
        "dev",
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--new-agent",
        "--memfs-startup",
        "skip",
        "-m",
        "sonnet-4.6-low",
        "--yolo",
        ...extraArgs,
      ],
      {
        cwd: process.cwd(),
        env: createAuthenticatedCliTestEnv(extraEnv),
      },
    );

    const objects: object[] = [];
    let buffer = "";
    let stdout = "";
    let inputIndex = 0;
    let initReceived = false;
    let closing = false;
    let rateLimited = false;

    const inputTypes = inputs.map((i) => {
      try {
        const parsed = JSON.parse(i);
        return parsed.type;
      } catch {
        return "invalid";
      }
    });
    const expectedUserResults =
      inputTypes.filter((t) => t === "user").length +
      (background?.resultCount ?? 0);
    const expectedControlResponses = inputTypes.filter(
      (t) => t === "control_request",
    ).length;
    const hasInvalidInput = inputTypes.includes("invalid");

    let userResultsReceived = 0;
    let controlResponsesReceived = 0;
    let errorResponsesReceived = 0;

    const maybeClose = () => {
      if (closing) return;

      const allUserResultsDone =
        expectedUserResults === 0 || userResultsReceived >= expectedUserResults;
      const allControlResponsesDone =
        expectedControlResponses === 0 ||
        controlResponsesReceived >= expectedControlResponses;
      const allInputsSent = inputIndex >= inputs.length;

      if (
        allInputsSent &&
        allUserResultsDone &&
        allControlResponsesDone &&
        (background?.isComplete(objects) ?? true)
      ) {
        closing = true;
        setTimeout(() => proc.stdin?.end(), 500);
      }
    };

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const obj: WireMessage = JSON.parse(line);
        objects.push(obj);

        if (rateLimited) return;
        if (
          (obj.type === "error" && RATE_LIMIT.test(obj.message)) ||
          (obj.type === "result" &&
            obj.subtype === "error" &&
            RATE_LIMIT.test(obj.result ?? "")) ||
          (obj.type === "control_response" &&
            obj.response.subtype === "error" &&
            RATE_LIMIT.test(obj.response.error))
        ) {
          rateLimited = true;
          proc.stdin?.end();
          return;
        }

        if (obj.type === "system" && obj.subtype === "init" && !initReceived) {
          initReceived = true;
          if (background && !obj.tools.includes(background.toolName)) {
            closing = true;
            proc.kill();
            reject(
              new Error(
                `Expected ${background.toolName} in the headless init tools. Received ${JSON.stringify(obj.tools)}.`,
              ),
            );
            return;
          }
          sendNextInput();
        }

        if (obj.type === "control_response") {
          controlResponsesReceived++;
          maybeClose();
        }

        if (obj.type === "result") {
          userResultsReceived++;
          if (inputIndex < inputs.length) {
            setTimeout(sendNextInput, 200);
          }
          maybeClose();
        }

        if (
          obj.type === "error" &&
          hasInvalidInput &&
          initReceived &&
          inputIndex > 0
        ) {
          errorResponsesReceived++;
          closing = true;
          setTimeout(() => proc.stdin?.end(), 500);
        }
      } catch {}
    };

    const sendNextInput = () => {
      if (!rateLimited && inputIndex < inputs.length) {
        proc.stdin?.write(`${inputs[inputIndex]}\n`);
        inputIndex++;
      }
    };

    proc.stdout?.on("data", (data) => {
      const chunk = data.toString();
      stdout += chunk;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        processLine(line);
      }
    });

    let stderr = "";
    proc.stderr?.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      if (buffer.trim()) {
        processLine(buffer);
      }

      const gotExpectedResults =
        !rateLimited &&
        initReceived &&
        inputIndex >= inputs.length &&
        userResultsReceived >= expectedUserResults &&
        (background?.isComplete(objects) ?? true) &&
        controlResponsesReceived >= expectedControlResponses &&
        (!hasInvalidInput || errorResponsesReceived > 0);

      if (objects.length === 0 && code !== 0) {
        reject(
          new Error(
            `Process exited with code ${code}, no output received.\n${formatCapturedOutput(
              {
                stdout,
                stderr,
                extra: {
                  args: extraArgs.join(" "),
                  turn_inputs_and_results: JSON.stringify({
                    stdin: inputs,
                    stream: objects,
                  }),
                },
              },
            )}`,
          ),
        );
      } else if (!gotExpectedResults) {
        reject(
          new Error(
            `Process exited with code ${code} before all expected responses were received. ` +
              `Got ${userResultsReceived}/${expectedUserResults} user results, ` +
              `${controlResponsesReceived}/${expectedControlResponses} control responses, ` +
              `${errorResponsesReceived}/${hasInvalidInput ? 1 : 0} invalid-input error responses. ` +
              `inputIndex: ${inputIndex}, initReceived: ${initReceived}.\n${formatCapturedOutput(
                {
                  stdout,
                  stderr,
                  extra: {
                    args: extraArgs.join(" "),
                    turn_inputs_and_results: JSON.stringify({
                      stdin: inputs,
                      stream: objects,
                    }),
                    recent_messages: summarizeRecentMessages(
                      objects as Array<Record<string, unknown>>,
                    ),
                  },
                },
              )}`,
          ),
        );
      } else {
        resolve(objects);
      }
    });

    const timeout = setTimeout(() => {
      proc.kill();
      reject(
        new Error(
          `Timeout after ${timeoutMs}ms. Received ${objects.length} objects, init: ${initReceived}, userResults: ${userResultsReceived}/${expectedUserResults}, controlResponses: ${controlResponsesReceived}/${expectedControlResponses}.\n${formatCapturedOutput(
            {
              stdout,
              stderr,
              extra: {
                args: extraArgs.join(" "),
                turn_inputs_and_results: JSON.stringify({
                  stdin: inputs,
                  stream: objects,
                }),
                recent_messages: summarizeRecentMessages(
                  objects as Array<Record<string, unknown>>,
                ),
                saw_result_event: stdout.includes('"type":"result"'),
              },
            },
          )}`,
        ),
      );
    }, timeoutMs);

    proc.on("close", () => clearTimeout(timeout));
  });
}

async function runBidirectional(
  inputs: string[],
  extraArgs: string[] = [],
  timeoutMs = 180000,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<object[]> {
  return runBidirectionalWithRetry(inputs, extraArgs, timeoutMs, 1, extraEnv);
}

async function runBidirectionalWithRetry(
  inputs: string[],
  extraArgs: string[] = [],
  timeoutMs = 180000,
  maxRetries = 1,
  extraEnv: NodeJS.ProcessEnv = {},
  background?: BackgroundExpectation,
): Promise<object[]> {
  let attempt = 0;
  const failedAttempts: Array<{ attempt: number; message: string }> = [];
  while (true) {
    try {
      return await runBidirectionalOnce(
        inputs,
        extraArgs,
        timeoutMs,
        extraEnv,
        background,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedAttempts.push({
        attempt: attempt + 1,
        message,
      });
      const rateLimited = RATE_LIMIT.test(message);
      const isRetriableError =
        error instanceof Error &&
        (rateLimited ||
          error.message.includes("Timeout after") ||
          error.message.includes(
            "before all expected responses were received",
          ));
      if (!isRetriableError || attempt >= maxRetries) {
        throw new Error(
          failedAttempts.length === 1
            ? message
            : `${message}\n${formatAttemptDiagnostics(
                failedAttempts.slice(0, -1),
              )}`,
        );
      }
      if (rateLimited) {
        const jitter = Math.floor(
          Math.random() * Math.min(500 * 2 ** attempt, 4000),
        );
        await Bun.sleep(1000 + jitter);
      }
      attempt += 1;
      console.warn(
        `[headless-input-format] retrying after transient/incomplete run (${attempt}/${maxRetries})`,
      );
    }
  }
}

async function createSubagentReportFixture(): Promise<{
  rootDir: string;
  reportPath: string;
  expectedReport: string;
}> {
  const rootDir = await mkdtemp(join(os.tmpdir(), "letta-headless-task-"));
  await mkdir(join(rootDir, "nested"), { recursive: true });
  const reportPath = join(rootDir, "nested", "report.txt");
  const expectedReport = `SUBAGENT-REPORT-${randomUUID()}`;
  await writeFile(reportPath, `${expectedReport}\n`);

  return {
    rootDir,
    reportPath,
    expectedReport,
  };
}

describe("input-format stream-json", () => {
  test(
    "multi-turn conversation maintains context",
    async () => {
      const objects = (await runBidirectionalWithRetry(
        [
          JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: "Say hello",
            },
          }),
          JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: "Say goodbye",
            },
          }),
        ],
        [],
        300000,
        1,
      )) as WireMessage[];

      const results = objects.filter(
        (o): o is ResultMessage => o.type === "result",
      );
      expect(results.length).toBeGreaterThanOrEqual(2);

      for (const result of results) {
        expect(result.subtype).toBe("success");
        expect(result.session_id).toBeDefined();
        expect(result.agent_id).toBeDefined();
      }

      const firstResult = results[0];
      const lastResult = results[results.length - 1];
      expect(firstResult).toBeDefined();
      expect(lastResult).toBeDefined();
      if (firstResult && lastResult) {
        expect(firstResult.session_id).toBe(lastResult.session_id);
      }
    },
    { timeout: 320000 },
  );

  test(
    "recover_pending_approvals returns structured recovery payload",
    async () => {
      const objects = (await runBidirectional([
        JSON.stringify({
          type: "control_request",
          request_id: "recover_1",
          request: { subtype: "recover_pending_approvals" },
        }),
      ])) as WireMessage[];

      const controlResponse = objects.find(
        (o): o is ControlResponse =>
          o.type === "control_response" &&
          o.response?.request_id === "recover_1",
      );
      expect(controlResponse).toBeDefined();
      expect(controlResponse?.response.subtype).toBe("success");

      if (controlResponse?.response.subtype === "success") {
        const recovery = controlResponse.response.response as
          | {
              recovered?: boolean;
              pending_approval?: boolean;
              approvals_processed?: number;
            }
          | undefined;
        expect(recovery?.recovered).toBe(true);
        expect(recovery?.pending_approval).toBe(false);
        expect(recovery?.approvals_processed).toBe(0);
      }
    },
    { timeout: 200000 },
  );

  test(
    "recover_pending_approvals agent mismatch returns error response",
    async () => {
      const objects = (await runBidirectional([
        JSON.stringify({
          type: "control_request",
          request_id: "recover_mismatch_1",
          request: {
            subtype: "recover_pending_approvals",
            agent_id: "agent-mismatch",
          },
        }),
      ])) as WireMessage[];

      const controlResponse = objects.find(
        (o): o is ControlResponse =>
          o.type === "control_response" &&
          o.response?.request_id === "recover_mismatch_1",
      );
      expect(controlResponse).toBeDefined();
      expect(controlResponse?.response.subtype).toBe("error");

      if (controlResponse?.response.subtype === "error") {
        expect(controlResponse.response.error).toContain(
          "recover_pending_approvals agent mismatch",
        );
      }
    },
    { timeout: 200000 },
  );

  test(
    "invalid JSON input returns error message",
    async () => {
      const objects = (await runBidirectional([
        "not valid json",
      ])) as WireMessage[];

      const errorMsg = objects.find(
        (o): o is ErrorMessage => o.type === "error",
      );
      expect(errorMsg).toBeDefined();
      expect(errorMsg?.message).toContain("Invalid JSON");
    },
    { timeout: 200000 },
  );

  test(
    "Agent tool with general-purpose subagent works",
    async () => {
      const fixture = await createSubagentReportFixture();

      try {
        const objects = (await runBidirectionalWithRetry(
          [
            JSON.stringify({
              type: "user",
              message: {
                role: "user",
                content:
                  "Launch exactly one Agent tool with the default Letta agent (no subagent_type). " +
                  `Ask the subagent to use Read on ${JSON.stringify(fixture.reportPath)} and return the file's contents verbatim. ` +
                  "Do not read the file yourself or call any other tools. " +
                  "After the Agent tool returns, reply with exactly LAUNCHED and end your turn. " +
                  "The tool return only confirms launch; it does not contain the report. " +
                  "Do not invent a task-notification or a report, poll, or read the output file. " +
                  "On the next user-role task-notification, copy the SUBAGENT-REPORT line from its result exactly, " +
                  "even if an earlier assistant message claimed to deliver a report. " +
                  "Return only that line, with no commentary or formatting.",
              },
            }),
          ],
          ["--tools", "Agent", "--base-tools", "none"],
          240000,
          1,
          { USER_CWD: fixture.rootDir },
          {
            toolName: "Agent",
            resultCount: 1,
            isComplete: (messages) =>
              messages.some((message) => {
                const result = message as Partial<ResultMessage>;
                return (
                  result.type === "result" &&
                  result.result?.includes(fixture.expectedReport) === true
                );
              }),
          },
        )) as WireMessage[];

        const results = objects.filter(
          (o): o is ResultMessage => o.type === "result",
        );
        expect(
          results.length,
          JSON.stringify(objects, null, 2),
        ).toBeGreaterThanOrEqual(2);
        const result = results
          .slice(1)
          .find((result) => result.result?.includes(fixture.expectedReport));
        expect(result).toBeDefined();
        expect(result?.subtype).toBe("success");

        const agentToolCalls = objects.filter((o) => {
          const m = o as {
            type?: string;
            message_type?: string;
            tool_call?: { name?: string };
          };
          return (
            m.type === "message" &&
            m.message_type === "tool_call_message" &&
            m.tool_call?.name === "Agent"
          );
        });
        expect(agentToolCalls, JSON.stringify(agentToolCalls)).toHaveLength(1);
        expect(
          objects.filter(
            (o) =>
              o.type === "message" &&
              "message_type" in o &&
              o.message_type === "tool_call_message",
          ),
        ).toHaveLength(1);

        expect(objects.some((o) => o.type === "auto_approval")).toBe(false);
        expect(
          objects.some(
            (o) =>
              o.type === "message" &&
              "message_type" in o &&
              o.message_type === "approval_request_message",
          ),
        ).toBe(false);

        expect(results[0]?.result?.trim()).toBe("LAUNCHED");
        expect(result?.result).toContain(fixture.expectedReport);
      } finally {
        await rm(fixture.rootDir, { recursive: true, force: true });
      }
    },
    { timeout: 520000 },
  );
});
