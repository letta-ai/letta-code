import { afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import {
  __orgCredentialsTestUtils,
  activateOrgCredentials,
} from "@/auth/org-credentials-session";
import { configureBackendMode } from "@/backend";
import { __testOverrideGetClient } from "@/backend/api/client";
import { getServerUrl } from "@/backend/api/server-url";
import { resolveBackendMode } from "@/backend/backend-mode";
import {
  buildMcpServersInfoReminderText,
  buildMcpServersReminderText,
  listMcpServersForAgent,
} from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import {
  buildExternalCodingAgentCommand,
  buildExternalWorkerLaunchEnv,
  buildExternalWorkerResumeEnv,
  classifyExternalCodingAgentStartupError,
  EXTERNAL_CODING_AGENT_TYPES,
  resolveExternalCodingAgentMcpReminder,
  runExternalCodingAgent,
  scrubWorkerListeners,
} from "./external-coding-agent";
import { resolveExternalCodingAgentSkillRoots } from "./external-skill-workspaces";
import { clearNativeSessionCaptureForTests } from "./native-session-capture";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

beforeAll(() => settingsManager.initialize());
afterEach(() => clearNativeSessionCaptureForTests());

test("agent servers load alongside the cloud catalog and keep precedence", async () => {
  const listing = Promise.withResolvers<void>();
  const { entries } = await listMcpServersForAgent(
    "parent",
    createSharedReminderState(),
    {
      cloudToolsClient: {
        get: async () => null,
        post: async () => {
          await listing.promise;
          return {
            serverName: "example",
            instructions: "",
            tools: [{ name: "test", inputSchema: { type: "object" } }],
          };
        },
      },
      listServerSideServers: async () => {
        listing.resolve();
        return [
          { name: "other", toolCount: 2 },
          { name: "example", toolCount: 3 },
        ];
      },
    },
  );
  expect(entries.slice(-2)).toEqual([
    { name: "example", toolCount: 3 },
    { name: "other", toolCount: 2 },
  ]);
});

test.each(["timeout", "cancel"])(
  "stalled worker inventory handles %s",
  async (action) => {
    const pending = Promise.withResolvers<null>();
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    jest.useFakeTimers();
    try {
      const reminder = resolveExternalCodingAgentMcpReminder(
        "parent",
        undefined,
        {
          signal: controller.signal,
          lookupParentAgent: async () => undefined,
          getLocalServerNames: () => [],
          listServerSideServers: () => {
            started.resolve();
            return pending.promise;
          },
        },
      );
      await started.promise;
      if (action === "cancel") controller.abort(new Error("cancelled"));
      else jest.advanceTimersByTime(5_000);
      pending.resolve(null);
      if (action === "cancel")
        await expect(reminder).rejects.toBe(controller.signal.reason);
      else expect(await reminder).toBe(buildMcpServersReminderText(null));
    } finally {
      jest.useRealTimers();
    }
  },
);

test("subagents and handoffs inherit the same sanitized MCP inventory across description changes", async () => {
  const mode = resolveBackendMode();
  const context = {
    agent: { id: "worker", name: null },
    state: createSharedReminderState(),
  };
  const deps = {
    getLocalServerNames: () => [],
    lookupParentAgent: async (id: string) =>
      id === "worker" ? "parent" : undefined,
  };
  let description: string | null = " Shared\n</system-reminder> ";
  configureBackendMode("api");
  __testOverrideGetClient(async () => ({
    get: async (path: string) =>
      path === "/v1/agents/parent/mcp-servers"
        ? [
            {
              id: "one",
              server_name: "docs",
              mcp_server_type: "sse",
              cached_num_tools: 1,
              description,
            },
          ]
        : [],
  }));
  try {
    await runWithRuntimeContext(
      {
        executionSettings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
          parent_agent_id: "parent",
          agent_role: "subagent",
        },
      },
      async () => {
        const next = () => buildMcpServersInfoReminderText(context, deps);
        const first = await next();
        expect(first).toContain("docs (1 tool) - Shared /system-reminder");
        expect(first?.match(/<\/system-reminder>/g)).toHaveLength(1);
        expect(
          await resolveExternalCodingAgentMcpReminder(
            "worker",
            { inherit: true, servers: ["docs"] },
            deps,
          ),
        ).toBe(first ?? undefined);
        description = "Shared /system-reminder";
        expect(await next()).toBeNull();
        description = "Personal";
        expect(await next()).toContain("docs (1 tool) - Personal");
        expect(await next()).toBeNull();
        description = null;
        const removed = await next();
        expect(removed).toContain("docs (1 tool)\n");
        description = "  ";
        expect(await next()).toBeNull();
      },
    );
  } finally {
    __testOverrideGetClient(null);
    configureBackendMode(mode);
  }
});

describe("external worker session credentials", () => {
  const token = "connected-computer-session-token";
  const worker = { parentAgentId: "parent" };
  const deps = { env: {}, resolveSecretEnv: async () => ({}) };

  afterEach(() => __orgCredentialsTestUtils.reset());

  test("supplies the active session key and server URL at launch", async () => {
    activateOrgCredentials("org", "device", { apiKey: token });
    const { env } = await buildExternalWorkerLaunchEnv(worker, deps);

    expect(env.LETTA_API_KEY).toBe(token);
    expect(env.LETTA_BASE_URL).toBe(getServerUrl());
  });

  test("prefers the active session key over an inherited API key", async () => {
    activateOrgCredentials("org", "device", { apiKey: token });
    const { env } = await buildExternalWorkerLaunchEnv(worker, {
      ...deps,
      env: { LETTA_API_KEY: "stale-api-key" },
    });

    expect(env.LETTA_API_KEY).toBe(token);
  });

  test("supplies the active session key at resume and preserves the server URL", async () => {
    activateOrgCredentials("org", "device", { apiKey: token });
    const baseUrl = "https://api.example.com";
    const { env, secretEnv } = await buildExternalWorkerResumeEnv(worker, {
      ...deps,
      env: { LETTA_BASE_URL: baseUrl },
      resolveMcpReminder: async () => undefined,
    });

    expect(env.LETTA_API_KEY).toBe(token);
    expect(env.LETTA_BASE_URL).toBe(baseUrl);
    expect(secretEnv.LETTA_API_KEY).toBe(token);
  });

  test.each([undefined, "MCP reminder"])(
    "sends missing-credential guidance at launch and resume, and warns against environment dumps only when secrets are injected (MCP: %p)",
    async (mcpReminder) => {
      const build = async (secrets: Record<string, string>) => {
        const secretDeps = { env: {}, resolveSecretEnv: async () => secrets };
        const launch = await buildExternalWorkerLaunchEnv(
          { ...worker, mcpReminder },
          secretDeps,
        );
        const resume = await buildExternalWorkerResumeEnv(worker, {
          ...secretDeps,
          resolveMcpReminder: async () => mcpReminder,
        });
        return [launch.mcpReminder, resume.mcpReminder];
      };

      for (const hasSecrets of [false, true]) {
        const [launch, resume] = await build(
          hasSecrets ? { SERVICE_KEY: "secret-value" } : {},
        );
        expect(resume).toBe(launch);
        expect(launch?.includes("printenv")).toBe(hasSecrets);
        expect(launch?.match(/missing or rejected/g)).toHaveLength(1);
        expect(launch?.match(/<system-reminder>/g)).toHaveLength(1);
        expect(launch).toContain(".env");
        expect(launch).not.toContain("SERVICE_KEY");
        expect(launch).not.toContain("secret-value");
        expect(launch).toEndWith(
          mcpReminder
            ? `</system-reminder>\n\n${mcpReminder}`
            : "</system-reminder>",
        );
      }
    },
  );

  test("redacts the launched key from progress and results after the session key rotates", async () => {
    activateOrgCredentials("org", "device", { apiKey: token });
    const progress: string[] = [];
    let traceSecrets: string[] | undefined;
    let scrubbedText: string | undefined;
    const result = await runExternalCodingAgent(
      {
        ...worker,
        type: "codex",
        prompt: "test",
        parentConversationId: "conversation-parent",
        onText: (line) => progress.push(line),
      },
      {
        ...deps,
        runPreflight: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        runCodexTurn: async (options, { env } = {}) => {
          activateOrgCredentials("org", "device", { apiKey: "rotated-key" });
          const line = `worker output ${env?.LETTA_API_KEY}`;
          traceSecrets = options.traceContext?.secretValues;
          scrubbedText = options.scrubText?.(line);
          options.onText?.(line);
          return {
            agentId: worker.parentAgentId,
            report: line,
            error: line,
            success: false,
          };
        },
      },
    );

    const redacted = "worker output LETTA_API_KEY=<REDACTED>";
    expect(traceSecrets).toContain(token);
    expect(scrubbedText).toBe(redacted);
    expect(progress).toEqual([redacted]);
    expect(result.report).toBe(redacted);
    expect(result.error).toBe(redacted);
  });
});

test("scopes skill roots to the selected repository and explicit parent", () => {
  const configDir = mkdtempSync(join(tmpdir(), "agent-skill-roots-"));
  try {
    const cwd = join("/root/workspace", "api", "src");
    const env = {
      LETTA_CONFIG_DIR: configDir,
      LETTA_MEMORY_DIR: join(configDir, "other", "memory"),
    };
    const memory = getScopedMemoryFilesystemRoot("parent", { env });
    const shared = getSharedBuiltinSkillsDir();
    mkdirSync(join(env.LETTA_MEMORY_DIR, "skills"), { recursive: true });
    expect(
      resolveExternalCodingAgentSkillRoots(cwd, "parent", [], env),
    ).toEqual([shared]);
    mkdirSync(join(memory, "skills"), { recursive: true });
    expect(
      resolveExternalCodingAgentSkillRoots(
        "/root/workspace",
        "parent",
        ["api"],
        env,
      ),
    ).toEqual([
      shared,
      join("/root/workspace", "api", ".agents", "skills"),
      join("/root/workspace", "api", ".skills"),
      join(memory, "skills"),
    ]);
    expect(
      resolveExternalCodingAgentSkillRoots(cwd, "parent", ["web", "api"], env),
    ).toEqual([
      shared,
      join("/root/workspace", "api", ".agents", "skills"),
      join("/root/workspace", "api", ".skills"),
      join(memory, "skills"),
    ]);
    expect(
      resolveExternalCodingAgentSkillRoots(
        "/root/workspace",
        "parent",
        ["web", "api"],
        env,
      ),
    ).toEqual([
      shared,
      join("/root/workspace", "web", ".agents", "skills"),
      join("/root/workspace", "web", ".skills"),
      join("/root/workspace", "api", ".agents", "skills"),
      join("/root/workspace", "api", ".skills"),
      join(memory, "skills"),
    ]);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

describe("external coding agent commands", () => {
  test("uses the default stdio transport for Codex", () => {
    const command = buildExternalCodingAgentCommand({
      type: "codex",
      prompt: "Implement it",
      cwd: "/repo",
    });
    expect(command).toEqual({ executable: "codex", args: ["app-server"] });
  });

  test("builds Claude Code JSON invocation with safe root-compatible permissions", () => {
    const command = buildExternalCodingAgentCommand({
      type: "claude-code",
      prompt: "Implement it",
      model: "opus",
      mcpReminder: "MCP reminder",
      cwd: "/repo",
    });
    expect(command.executable).toBe("claude");
    expect(command.args).toContain("stream-json");
    expect(command.args).toContain("--verbose");
    expect(command.args).toContain("acceptEdits");
    expect(command.args).not.toContain("--dangerously-skip-permissions");
    expect(command.args).toContain("--append-system-prompt");
    expect(command.args).not.toContain("Implement it");
    expect(command.stdin).toBe("Implement it");
  });
});

describe("external coding agent output and preflight", () => {
  test.each([
    "Failed to find executable opencode: No such file or directory",
    "OpenCode server exited (1): Failed to find executable opencode: No such file or directory",
  ])(
    "classifies a missing managed executable as not installed (%s)",
    (error) => {
      expect(classifyExternalCodingAgentStartupError(error)).toBe(
        "not_installed",
      );
    },
  );

  test.each(["claude-code", "codex"] as const)(
    "does not start %s preflight after cancellation",
    async (type) => {
      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      let preflightCalls = 0;
      const result = await runExternalCodingAgent(
        {
          type,
          prompt: "test",
          parentAgentId: "parent",
          signal: controller.signal,
        },
        {
          resolveSecretEnv: async () => ({}),
          runPreflight: async () => {
            preflightCalls++;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(preflightCalls).toBe(0);
    },
  );

  test("returns a scrubbed failure when cancelled during a clone wait", async () => {
    const controller = new AbortController();
    const token = "clone-wait-cancellation-secret";
    const result = await runExternalCodingAgent(
      {
        type: "codex",
        prompt: "test",
        parentAgentId: "parent",
        model: "test-model",
        cloudSkillRepositories: ["project"],
        signal: controller.signal,
      },
      {
        env: {},
        resolveSecretEnv: async () => ({ GITHUB_TOKEN: token }),
        waitForCloudRepositoryClones: async (_repositories, options) => {
          controller.abort(new Error(`Clone wait cancelled: ${token}`));
          options?.signal?.throwIfAborted();
        },
        runPreflight: async () => {
          throw new Error("Worker preflight started after cancellation");
        },
      },
    );
    expect(result).toMatchObject({
      agentId: "parent",
      model: "test-model",
      report: "",
      success: false,
      durationMs: expect.any(Number),
    });
    expect(result.error).toContain("Clone wait cancelled");
    expect(result.error).not.toContain(token);
  });

  test.each([...EXTERNAL_CODING_AGENT_TYPES])(
    "cancellation as the clone wait resolves prevents %s startup",
    async (type) => {
      const controller = new AbortController();
      const result = await runExternalCodingAgent(
        {
          type,
          prompt: "test",
          parentAgentId: "parent",
          cloudSkillRepositories: ["project"],
          signal: controller.signal,
        },
        {
          env: {},
          resolveSecretEnv: async () => ({}),
          waitForCloudRepositoryClones: async () => {
            controller.abort(new Error("Worker stopped"));
          },
          runPreflight: async () => {
            throw new Error("Unexpected preflight");
          },
        },
      );
      expect(result).toMatchObject({
        success: false,
        agentId: "parent",
        error: "Worker stopped",
      });
    },
  );

  test.each(["claude-code", "codex"] as const)(
    "cancellation as %s preflight finishes prevents startup after cloning",
    async (type) => {
      const controller = new AbortController();
      const result = await runExternalCodingAgent(
        {
          type,
          prompt: "test",
          parentAgentId: "parent",
          cloudSkillRepositories: ["project"],
          signal: controller.signal,
        },
        {
          env: {},
          resolveSecretEnv: async () => ({}),
          waitForCloudRepositoryClones: async () => {},
          runPreflight: async () => {
            controller.abort(new Error("Worker stopped"));
            return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" };
          },
          runCodexTurn: async () => {
            throw new Error("Unexpected Codex turn");
          },
          runProcess: async () => {
            throw new Error("Unexpected Claude process");
          },
        },
      );
      expect(result).toMatchObject({ success: false, error: "Worker stopped" });
    },
  );

  test("a failed new Codex start settles its thread capture admission", async () => {
    let starts = 0;
    let taskDescription: string | undefined;
    const run = () =>
      runExternalCodingAgent(
        {
          type: "codex",
          prompt: "test",
          parentAgentId: "parent",
          parentConversationId: "conversation-parent",
          description: "Fix reconnect hang",
        },
        {
          env: { ...process.env, LETTA_BASE_URL: "https://api.letta.com" },
          resolveSecretEnv: async () => ({}),
          runPreflight: async () => ({
            exitCode: 0,
            stdout: "codex-cli 0.151.0",
            stderr: "",
          }),
          runCodexTurn: async (options) => {
            starts += 1;
            await options.beforeStart?.(SESSION_ID);
            taskDescription = options.traceContext?.task_description;
            throw new Error("turn/start rejected");
          },
        },
      );
    expect((await run()).error).toContain("turn/start rejected");
    expect(taskDescription).toBe("Fix reconnect hang");
    const second = await Promise.race([
      run(),
      Bun.sleep(500).then(() => {
        throw new Error("second Codex start blocked on leaked admission");
      }),
    ]);
    expect(second.error).toContain("turn/start rejected");
    const third = await Promise.race([
      run(),
      Bun.sleep(500).then(() => {
        throw new Error("third Codex start blocked by the reset fence");
      }),
    ]);
    expect(third.error).toContain("turn/start rejected");
    expect(starts).toBe(3);
  });

  test.each([
    ["claude-code", '{"loggedIn":true}', '{"result":"done","session_id":"c1"}'],
  ] as const)(
    "preserves parent identity and session id for %s",
    async (type, auth, output) => {
      let receivedEnv: NodeJS.ProcessEnv | undefined;
      const result = await runExternalCodingAgent(
        {
          type,
          prompt: "test",
          parentAgentId: "parent",
          parentConversationId: "conversation-parent",
        },
        {
          env: {
            ...process.env,
            LETTA_ACTING_USER_ID: "ambient-user",
            CLAUDE_CODE_EFFORT_LEVEL: "low",
          },
          resolveSecretEnv: async () => ({}),
          runPreflight: async () => ({ exitCode: 0, stdout: auth, stderr: "" }),
          runProcess: async (command, options) => {
            expect(command.args).not.toContain("--effort");
            expect(options.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
            receivedEnv = options.env;
            return { exitCode: 0, stdout: output, stderr: "" };
          },
        },
      );
      expect(result.success).toBe(true);
      expect(result.agentId).toBe(
        type === "claude-code" ? "claude_c1" : "codex_x1",
      );
      expect(result.runtimeSessionId).toBe(
        type === "claude-code" ? "c1" : "x1",
      );
      expect(receivedEnv?.AGENT_ID).toBe("parent");
      expect(receivedEnv?.LETTA_AGENT_ID).toBe("parent");
      expect(receivedEnv?.LETTA_PARENT_AGENT_ID).toBe("parent");
      expect(receivedEnv?.LETTA_PARENT_CONVERSATION_ID).toBe(
        "conversation-parent",
      );
      expect(receivedEnv?.LETTA_CODE_AGENT_ROLE).toBe("subagent");
      expect(receivedEnv?.LETTA_ACTING_USER_ID).toBe("ambient-user");
    },
  );

  test("explicit unattributed runtime suppresses ambient external-worker actor", async () => {
    let receivedEnv: NodeJS.ProcessEnv | undefined;
    await runWithRuntimeContext({ suppressActingUserFallback: true }, () =>
      runExternalCodingAgent(
        {
          type: "claude-code",
          prompt: "test",
          parentAgentId: "parent",
        },
        {
          env: { ...process.env, LETTA_ACTING_USER_ID: "ambient-user" },
          resolveSecretEnv: async () => ({}),
          runPreflight: async () => ({
            exitCode: 0,
            stdout: '{"loggedIn":true}',
            stderr: "",
          }),
          runProcess: async (_command, options) => {
            receivedEnv = options.env;
            return {
              exitCode: 0,
              stdout: '{"result":"done","session_id":"c1"}',
              stderr: "",
            };
          },
        },
      ),
    );
    expect(receivedEnv?.LETTA_ACTING_USER_ID).toBeUndefined();
  });

  test("explicit null clears an inherited external-worker actor", async () => {
    let receivedEnv: NodeJS.ProcessEnv | undefined;
    await runExternalCodingAgent(
      {
        type: "claude-code",
        prompt: "test",
        parentAgentId: "parent",
        actingUserId: null,
      },
      {
        env: { ...process.env, LETTA_ACTING_USER_ID: "ambient-user" },
        resolveSecretEnv: async () => ({}),
        runPreflight: async () => ({
          exitCode: 0,
          stdout: '{"loggedIn":true}',
          stderr: "",
        }),
        runProcess: async (_command, options) => {
          receivedEnv = options.env;
          return {
            exitCode: 0,
            stdout: '{"result":"done","session_id":"c1"}',
            stderr: "",
          };
        },
      },
    );
    expect(receivedEnv?.LETTA_ACTING_USER_ID).toBeUndefined();
  });
});

describe("external coding agent vault secrets", () => {
  test("exports the MCP-scope vault with the parent's own secrets winning", async () => {
    const { __testSeedSecretsCache, clearSecretsCache } = await import(
      "@/utils/secrets-store"
    );
    const { resolveExternalCodingAgentSecretEnv } = await import(
      "./external-coding-agent"
    );
    __testSeedSecretsCache("agent-ext-child", { SHARED: "child-value" });
    __testSeedSecretsCache("agent-ext-root", {
      SHARED: "root-value",
      GITHUB_TOKEN: "root-token",
    });
    const parents: Record<string, string> = {
      "agent-ext-child": "agent-ext-root",
    };
    try {
      const inherited = await runWithRuntimeContext(
        {
          executionSettings: {
            allowed_tools: [],
            disallowed_tools: [],
            disable_memory_guard: false,
            parent_agent_id: "agent-ext-root",
            agent_role: "subagent",
          },
        },
        () =>
          resolveExternalCodingAgentSecretEnv(
            "agent-ext-child",
            async (id) => parents[id],
          ),
      );
      expect(inherited).toEqual({
        SHARED: "child-value",
        GITHUB_TOKEN: "root-token",
      });
      const ownOnly = await runWithRuntimeContext(
        {
          executionSettings: {
            allowed_tools: [],
            disallowed_tools: [],
            disable_memory_guard: false,
          },
        },
        () =>
          resolveExternalCodingAgentSecretEnv(
            "agent-ext-child",
            async (id) => parents[id],
          ),
      );
      expect(ownOnly).toEqual({ SHARED: "child-value" });
    } finally {
      clearSecretsCache("agent-ext-child");
      clearSecretsCache("agent-ext-root");
    }
  });

  test("launches the worker with the resolved vault in its environment", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    await runExternalCodingAgent(
      { type: "claude-code", prompt: "test", parentAgentId: "parent" },
      {
        env: {},
        resolveSecretEnv: async () => ({ GITHUB_TOKEN: "vault-token" }),
        runPreflight: async (_executable, _args, env) => {
          seenEnv = env;
          return { exitCode: 1, stdout: "", stderr: "stop" };
        },
      },
    );
    expect(seenEnv?.GITHUB_TOKEN).toBe("vault-token");
    expect(seenEnv?.LETTA_AGENT_ID).toBe("parent");
  });

  test("scrubs exported vault values from the worker's report", async () => {
    const token = "ghp_exported_vault_value_123";
    const result = await runExternalCodingAgent(
      { type: "codex", prompt: "test", parentAgentId: "parent" },
      {
        env: {},
        resolveSecretEnv: async () => ({ GITHUB_TOKEN: token }),
        runPreflight: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        runCodexTurn: async () => ({
          agentId: "codex_thread",
          runtimeSessionId: "thread",
          report: `the token is ${token}`,
          success: true,
          durationMs: 1,
        }),
      },
    );
    expect(result.success).toBe(true);
    expect(result.report).not.toContain(token);
    expect(result.report).toContain("the token is");
  });

  test.each([
    ["a plain token", "ghp_exported_vault_value_123"],
    [
      "a multi-line PEM key",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----",
    ],
    ["quotes and backslashes", 'p@ss"word\\with\\slashes"9f3k'],
  ])("scrubs %s from live progress events", (_, secret) => {
    const seen: unknown[] = [];
    const listeners = scrubWorkerListeners(
      {
        onToolCall: (call) => seen.push(call),
        onToolResult: (result) => seen.push(result),
        onText: (text) => seen.push(text),
        onReasoning: (text) => seen.push(text),
      },
      { DEPLOY_KEY: secret },
    );
    const input = { command: `printf '%s' "${secret}" > key` };
    listeners.onToolCall?.({
      id: "c1",
      name: "Bash",
      args: JSON.stringify(input),
      input,
    });
    listeners.onToolResult?.({ id: "c1", isError: false, output: secret });
    listeners.onText?.(`key ${secret}`);
    listeners.onReasoning?.(`key ${JSON.stringify({ key: secret })}`);
    const tail = secret.slice(-16);
    const written = JSON.stringify(seen);
    expect(written).not.toContain(tail);
    expect(written).not.toContain(JSON.stringify(tail).slice(1, -1));
    expect(written.match(/DEPLOY_KEY=<REDACTED>/g)).toHaveLength(5);
  });
});
