import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = process.cwd();
const scriptDir = join(
  repoRoot,
  "src",
  "skills",
  "builtin",
  "letta",
  "self-configuration",
  "scripts",
);
const updateAgentSettingsScript = join(scriptDir, "update-agent-settings.ts");
const updateCompactionPromptScript = join(
  scriptDir,
  "update-compaction-prompt.ts",
);
const tempDirs: string[] = [];

const isolatedEnvKeys = [
  "AGENT_ID",
  "CONVERSATION_ID",
  "LETTA_API_KEY",
  "LETTA_BASE_URL",
];

type RecordedRequest = {
  method: string;
  url: string;
  body: string;
};

type JsonHandler = (
  request: IncomingMessage,
  body: string,
) =>
  | Promise<{ status: number; json: unknown }>
  | { status: number; json: unknown };

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTempText(prefix: string, name: string, value: string): string {
  const dir = makeTempDir(prefix);
  const filePath = join(dir, name);
  writeFileSync(filePath, value, "utf8");
  return filePath;
}

async function runScript(
  scriptPath: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  for (const key of isolatedEnvKeys) delete childEnv[key];
  Object.assign(childEnv, env);

  const proc = Bun.spawn({
    cmd: ["bun", scriptPath, ...args],
    cwd: repoRoot,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function withJsonServer<T>(
  handler: JsonHandler,
  run: (baseUrl: string, requests: RecordedRequest[]) => Promise<T>,
): Promise<T> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({
      method: request.method ?? "",
      url: request.url ?? "",
      body,
    });

    try {
      const result = await handler(request, body);
      response.statusCode = result.status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(result.json));
    } catch (error) {
      response.statusCode = 500;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("server did not bind a TCP port"));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });

  try {
    return await run(baseUrl, requests);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function parseJsonOutput(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
  }
});

test("update-agent-settings refuses server operations without a base URL", async () => {
  const result = await runScript(
    updateAgentSettingsScript,
    ["--target", "agent", "--agent-id", "agent-test", "--show"],
    { LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Set LETTA_BASE_URL or pass --base-url");
  expect(result.stderr).toContain("current Letta server");
});

test("update-agent-settings rejects cross-agent server operations without escape hatch", async () => {
  const result = await runScript(
    updateAgentSettingsScript,
    ["--target", "agent", "--agent-id", "agent-other", "--show"],
    { AGENT_ID: "agent-current", LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Refusing to target agent agent-other");
  expect(result.stderr).toContain("AGENT_ID is agent-current");
  expect(result.stderr).toContain("--allow-other-agent");
});

test("update-agent-settings allow-other-agent permits verified cross-agent show", async () => {
  await withJsonServer(
    (request) => {
      if (
        request.method === "GET" &&
        request.url === "/v1/agents/agent-other"
      ) {
        return { status: 200, json: { id: "agent-other", name: "Other" } };
      }
      return { status: 500, json: { error: "unexpected request" } };
    },
    async (baseUrl, requests) => {
      const result = await runScript(
        updateAgentSettingsScript,
        [
          "--target",
          "agent",
          "--agent-id",
          "agent-other",
          "--show",
          "--allow-other-agent",
          "--base-url",
          baseUrl,
        ],
        { AGENT_ID: "agent-current", LETTA_API_KEY: "test-key" },
      );

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(parseJsonOutput(result.stdout)).toEqual({
        id: "agent-other",
        name: "Other",
      });
      expect(requests.map((request) => request.method)).toEqual(["GET"]);
    },
  );
});

test("update-agent-settings rejects cross-conversation live writes without escape hatch", async () => {
  const result = await runScript(
    updateAgentSettingsScript,
    [
      "--target",
      "conversation",
      "--conversation-id",
      "conv-other",
      "--model",
      "openai/gpt-5.2",
    ],
    { CONVERSATION_ID: "conv-current", LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Refusing to target conversation conv-other");
  expect(result.stderr).toContain("CONVERSATION_ID is conv-current");
});

test("update-agent-settings live system replacement requires confirmation", async () => {
  const systemFile = writeTempText(
    "self-config-system-",
    "system.txt",
    "new system prompt\n",
  );

  const result = await runScript(
    updateAgentSettingsScript,
    [
      "--target",
      "agent",
      "--agent-id",
      "agent-test",
      "--system-file",
      systemFile,
    ],
    { LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "Live --system-file writes require --confirm-system-replacement",
  );
});

test("update-compaction-prompt rejects cross-agent dry runs without escape hatch", async () => {
  const promptFile = writeTempText(
    "self-config-prompt-mismatch-",
    "prompt.txt",
    "new compaction prompt\n",
  );

  const result = await runScript(
    updateCompactionPromptScript,
    ["--agent-id", "agent-other", "--prompt-file", promptFile, "--dry-run"],
    { AGENT_ID: "agent-current", LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Refusing to target agent agent-other");
  expect(result.stderr).toContain("AGENT_ID is agent-current");
});

test("update-compaction-prompt live writes require confirmation", async () => {
  const promptFile = writeTempText(
    "self-config-prompt-confirm-",
    "prompt.txt",
    "new compaction prompt\n",
  );

  const result = await runScript(
    updateCompactionPromptScript,
    ["--agent-id", "agent-test", "--prompt-file", promptFile],
    { LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "Live compaction prompt writes require --confirm-compaction-prompt",
  );
});

test("update-compaction-prompt refuses server operations without a base URL", async () => {
  const promptFile = writeTempText(
    "self-config-prompt-base-url-",
    "prompt.txt",
    "new compaction prompt\n",
  );

  const result = await runScript(
    updateCompactionPromptScript,
    ["--agent-id", "agent-test", "--prompt-file", promptFile, "--dry-run"],
    { LETTA_API_KEY: "test-key" },
  );

  expect(result.stdout).toBe("");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Set LETTA_BASE_URL or pass --base-url");
  expect(result.stderr).toContain("current Letta server");
});
