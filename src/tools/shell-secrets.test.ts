import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bash } from "@/tools/impl/bash";
import {
  buildPowerShellCommand,
  POWERSHELL_UTF8_OUTPUT_PREFIX,
} from "@/tools/impl/shell-launchers";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
  type ToolReturnContent,
} from "@/tools/manager";
import { createTempRuntimeScriptCommand } from "@/tools/runtime-script";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import {
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";

const TEST_AGENT_ID = "agent-shell-secrets";

const seededSecrets = {
  API_KEY: "sk-12345",
  PASSWORD: "he$$o",
  TOKEN: "$foo$bar",
  BACKTICK: "`whoami`",
  PROFILE: "letta",
} as const;

afterEach(() => {
  clearSecretsCache(TEST_AGENT_ID);
});

const secretEnv = {
  PASSWORD: seededSecrets.PASSWORD,
  BACKTICK: seededSecrets.BACKTICK,
  TOKEN: seededSecrets.TOKEN,
};

function seedSecrets(): void {
  __testSeedSecretsCache(TEST_AGENT_ID, seededSecrets);
}

function literalSecretCommand(): string {
  return process.platform === "win32"
    ? "Write-Output $PASSWORD; Write-Output $BACKTICK; Write-Output $TOKEN"
    : 'printf "%s\\n%s\\n%s" "$PASSWORD" "$BACKTICK" "$TOKEN"';
}

function expectLiteralSecrets(output: string): void {
  expect(output).toContain("he$$o");
  expect(output).toContain("`whoami`");
  expect(output).toContain("$foo$bar");
}

const SHELL_WAIT_TIMEOUT_MS = process.platform === "win32" ? 15_000 : 5_000;

async function waitForQueuedMessage(
  messages: QueuedMessage[],
  predicate: (message: QueuedMessage) => boolean,
): Promise<QueuedMessage> {
  const deadline = Date.now() + SHELL_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const message = messages.find(predicate);
    if (message) return message;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for the background completion notice");
}

async function waitForFileContent(
  filePath: string,
  predicate: (content: string) => boolean,
): Promise<string> {
  const deadline = Date.now() + SHELL_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const content = readFileSync(filePath, "utf8");
    if (predicate(content)) return content;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for background output in ${filePath}`);
}

function toolReturnText(toolReturn: ToolReturnContent): string {
  return typeof toolReturn === "string"
    ? toolReturn
    : toolReturn
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
}

describe("shell secret scrubbing", () => {
  test("scrubs shell-sensitive secret values literally", async () => {
    await seedSecrets();
    expect(
      scrubSecretsFromString(
        `pw=${seededSecrets.PASSWORD} x=${seededSecrets.BACKTICK}`,
        seededSecrets,
      ),
    ).toBe("pw=PASSWORD=<REDACTED> x=BACKTICK=<REDACTED>");
  });
});

describe("shell secret execution", () => {
  test("PowerShell aliases dynamically injected secret env vars", () => {
    const command = buildPowerShellCommand("Write-Output $API_KEY", [
      "API_KEY",
      "BAD;Write-Output pwned",
    ]);

    expect(command).toContain("$API_KEY = $env:API_KEY");
    expect(command).not.toContain("BAD;Write-Output pwned");
    expect(command.startsWith(POWERSHELL_UTF8_OUTPUT_PREFIX)).toBe(true);
    expect(command.endsWith("Write-Output $API_KEY")).toBe(true);
  });

  test("Bash expands injected secret env values literally", async () => {
    const result = await bash({
      command: literalSecretCommand(),
      description: "Test secret env expansion",
      secretEnv,
    });

    expect(result.status).toBe("success");
    expectLiteralSecrets(result.content[0]?.text ?? "");
  });

  test(
    "keeps background output scoped to the launch secrets",
    async () => {
      await seedSecrets();
      const context = await prepareToolExecutionContextForSpecificTools(
        ["Bash"],
        {
          runtimeContext: {
            agentId: TEST_AGENT_ID,
            workingDirectory: process.cwd(),
          },
          workingDirectory: process.cwd(),
        },
      );

      const runtimeScript = createTempRuntimeScriptCommand(
        "const value = process.env.PASSWORD ?? ''; process.stdout.write(value.slice(0, 2)); setTimeout(() => process.stdout.write(value.slice(2)), 25)",
      );
      const queued: QueuedMessage[] = [];
      setMessageQueueAdder((message) => queued.push(message));
      try {
        const launched = await executeTool(
          "Bash",
          {
            command: `${runtimeScript.command} $PASSWORD`,
            description: "Print a split background secret",
            run_in_background: true,
          },
          { toolContextId: context.contextId },
        );
        const launchedText = toolReturnText(launched.toolReturn);
        const taskId = launchedText.match(/ID: (bash_\d+)/)?.[1];
        const outputFile = launchedText.match(/Output file: (.+)/)?.[1];
        expect(taskId).toBeString();
        expect(outputFile).toBeString();

        const output = await waitForFileContent(
          outputFile as string,
          (content) => content.includes("PASSWORD=<REDACTED>"),
        );
        expect(output).toContain("PASSWORD=<REDACTED>");
        expect(output).not.toContain(seededSecrets.PASSWORD);

        const notice = await waitForQueuedMessage(
          queued,
          (message) =>
            message.kind === "task_notification" &&
            message.text.includes(`<task-id>${taskId}</task-id>`),
        );
        expect(notice.text).not.toContain(seededSecrets.PASSWORD);
      } finally {
        setMessageQueueAdder(null);
        releaseToolExecutionContext(context.contextId);
        runtimeScript.cleanup();
      }
    },
    process.platform === "win32" ? 25_000 : 5_000,
  );

  test("executeTool injects and scrubs referenced shell secrets", async () => {
    await seedSecrets();
    const command = literalSecretCommand();
    const context = await prepareToolExecutionContextForSpecificTools(
      ["Bash"],
      {
        runtimeContext: {
          agentId: TEST_AGENT_ID,
          workingDirectory: process.cwd(),
        },
        workingDirectory: process.cwd(),
      },
    );

    try {
      const calls = [
        ["Bash", { command, description: "Test shell secrets" }],
      ] as const;

      for (const [toolName, args] of calls) {
        const result = await executeTool(toolName, args, {
          toolContextId: context.contextId,
        });
        const output = toolReturnText(result.toolReturn);

        expect(result.status).toBe("success");
        expect(output).toContain("PASSWORD=<REDACTED>");
        expect(output).toContain("BACKTICK=<REDACTED>");
        expect(output).toContain("TOKEN=<REDACTED>");
        expect(output).not.toContain(seededSecrets.PASSWORD);
        expect(output).not.toContain(seededSecrets.BACKTICK);
        expect(output).not.toContain(seededSecrets.TOKEN);
      }
    } finally {
      releaseToolExecutionContext(context.contextId);
    }
  });
});
