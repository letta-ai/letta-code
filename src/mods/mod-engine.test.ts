import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Letta from "@letta-ai/letta-client";
import type { Backend } from "@/backend";
import { clearRegisteredPiProviders } from "@/backend/dev/pi-provider-mod-registry";
import { getModErrorDiagnostics } from "@/mods/mod-diagnostics";
import { createModEngine, type ModEngine } from "@/mods/mod-engine";
import {
  clearModPermissions,
  getModPermissionDefinition,
} from "@/mods/permission-registry";
import { clearModTools, getModToolDefinition } from "@/mods/tool-registry";
import type { ModCapabilities, ModContext, ModPanelHandle } from "@/mods/types";

type ModTestGlobal = typeof globalThis & {
  __lettaModBackend?: unknown;
  __lettaModBackendCalls?: string[];
  __lettaModForkResult?: { id: string };
  __lettaModHistoryResult?: string[];
  __lettaModCapabilities?: ModCapabilities;
  __lettaModEvents?: string[];
  __lettaModGate?: Promise<void>;
  __lettaModPanel?: ModPanelHandle;
  __lettaModSignal?: AbortSignal;
  __lettaModStarted?: () => void;
  __lettaSwapBackend?: () => void;
};

function createTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "letta-mod-engine-"));
}

function createModContext(): ModContext {
  return {
    app: { version: "test" },
    backgroundAgents: [],
    subagents: { list: () => [] },
    contextWindow: {
      currentUsage: null,
      remainingPercentage: null,
      size: 200000,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      usedPercentage: null,
    },
    cost: {
      totalApiDurationMs: 0,
      totalCostUsd: null,
      totalDurationMs: 0,
      totalLinesAdded: null,
      totalLinesRemoved: null,
    },
    cwd: "/tmp/project",
    lastRunId: null,
    memfs: { enabled: false, memoryDir: null },
    model: {
      displayName: "Sonnet",
      id: "model-1",
      provider: "anthropic",
      reasoningEffort: null,
    },
    networkPhase: null,
    permissionMode: "standard",
    reflection: { mode: null, stepCount: 0 },
    sessionId: "conversation-1",
    conversationSummary: null,
    systemPromptId: null,
    terminalWidth: 80,
    toolset: "default",
    agent: { id: "agent-1", name: "Amelia" },
    workspace: {
      cwd: "/tmp/project",
      currentDir: "/tmp/project",
      projectDir: "/tmp/project",
    },
  };
}

function createEngine(
  root: string,
  capabilities?: ModCapabilities,
  backend?: Backend,
  agentModsDirectory?: string,
): ModEngine {
  return createModEngine({
    ...(agentModsDirectory ? { agentModsDirectory } : {}),
    cacheDirectory: path.join(root, "mod-cache"),
    ...(backend ? { getBackend: () => backend } : {}),
    ...(capabilities ? { capabilities } : {}),
    getClient: async () => ({}) as unknown as Letta,
    globalModsDirectory: path.join(root, "global-mods"),
  });
}

describe("mod engine", () => {
  afterEach(() => {
    clearModPermissions();
    clearModTools();
    clearRegisteredPiProviders();
  });

  test("agent permissions shadow global permissions", async () => {
    const root = createTempDir();
    try {
      const globalMods = path.join(root, "global-mods");
      const agentMods = path.join(root, "memory", "mods");
      const globalPath = path.join(globalMods, "permission.ts");
      const agentPath = path.join(agentMods, "permission.ts");
      mkdirSync(globalMods, { recursive: true });
      mkdirSync(agentMods, { recursive: true });
      writeFileSync(
        globalPath,
        `export default function(letta) {
          letta.permissions.register({
            id: "shell-policy",
            description: "Global shell policy",
            check() { return { decision: "ask" }; },
          });
        }`,
      );
      writeFileSync(
        agentPath,
        `export default function(letta) {
          letta.permissions.register({
            id: "shell-policy",
            description: "Agent shell policy",
            check() { return { decision: "deny" }; },
          });
        }`,
      );

      const engine = createEngine(root, undefined, undefined, agentMods);
      await engine.reload();
      const snapshot = engine.getSnapshot();

      expect(getModErrorDiagnostics(snapshot.diagnostics)).toEqual([]);
      expect(snapshot.permissions["shell-policy"]).toMatchObject({
        description: "Agent shell policy",
        owner: { path: agentPath, scope: "agent" },
      });
      expect(getModPermissionDefinition("shell-policy")).toMatchObject({
        description: "Agent shell policy",
        owner: { path: agentPath, scope: "agent" },
      });

      engine.dispose();
      expect(getModPermissionDefinition("shell-policy")).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("keeps backend internal and exposes scoped conversation helpers to events", async () => {
    const root = createTempDir();
    const testGlobal = globalThis as ModTestGlobal;
    delete testGlobal.__lettaModBackend;
    delete testGlobal.__lettaModForkResult;

    const backend = {
      forkConversation: async (
        ...[conversationId, options]: Parameters<Backend["forkConversation"]>
      ) => ({
        id: `${conversationId}:${options?.agentId}:${options?.hidden ? "hidden" : "visible"}`,
      }),
    } as unknown as Backend;

    try {
      const modDir = path.join(root, "global-mods");
      const modPath = path.join(modDir, "backend.ts");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        modPath,
        `export default async function(letta) {
          globalThis.__lettaModBackend = letta.backend;
          letta.events.on("conversation_open", async (_event, ctx) => {
            globalThis.__lettaModForkResult = await ctx.conversation.fork({ hidden: true });
          });
        }`,
      );

      const engine = createEngine(root, undefined, backend);
      await engine.reload();
      await engine.emitEvent(
        "conversation_open",
        {
          agentId: "agent-1",
          agentName: "Amelia",
          conversationId: "conv-1",
          reason: "startup",
        },
        createModContext(),
      );

      const forkResult = testGlobal.__lettaModForkResult as
        | { id: string }
        | undefined;
      expect(testGlobal.__lettaModBackend).toBeUndefined();
      expect(forkResult).toMatchObject({
        id: "conv-1:agent-1:hidden",
      });
      expect(getModErrorDiagnostics(engine.getSnapshot().diagnostics)).toEqual(
        [],
      );
    } finally {
      delete testGlobal.__lettaModBackend;
      delete testGlobal.__lettaModForkResult;
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("captures backend once per event invocation for composed conversation helpers", async () => {
    const root = createTempDir();
    const testGlobal = globalThis as ModTestGlobal;
    testGlobal.__lettaModBackendCalls = [];
    delete testGlobal.__lettaModHistoryResult;
    delete testGlobal.__lettaSwapBackend;

    const createBackend = (label: string) =>
      ({
        forkConversation: async (
          ...[conversationId, options]: Parameters<Backend["forkConversation"]>
        ) => {
          testGlobal.__lettaModBackendCalls?.push(
            `${label}:fork:${conversationId}:${options?.agentId}:${options?.hidden}`,
          );
          return { id: `${label}-forked-conversation` };
        },
        listConversationMessages: async (
          ...[conversationId, body]: Parameters<
            Backend["listConversationMessages"]
          >
        ) => {
          testGlobal.__lettaModBackendCalls?.push(
            `${label}:history:${conversationId}:${body?.limit}`,
          );
          return {
            getPaginatedItems: () => [{ id: `${label}-message` }],
          };
        },
      }) as unknown as Backend;

    const backendA = createBackend("a");
    const backendB = createBackend("b");
    let activeBackend = backendA;
    testGlobal.__lettaSwapBackend = () => {
      activeBackend = backendB;
    };

    try {
      const modDir = path.join(root, "global-mods");
      const modPath = path.join(modDir, "scoped-backend.ts");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        modPath,
        `export default function(letta) {
          letta.events.on("conversation_open", async (_event, ctx) => {
            const fork = await ctx.conversation.fork({ hidden: true });
            globalThis.__lettaSwapBackend();
            const history = await fork.getHistory({ limit: 1 });
            globalThis.__lettaModHistoryResult = history.map((message) => message.id);
          });
        }`,
      );

      const engine = createModEngine({
        cacheDirectory: path.join(root, "mod-cache"),
        getBackend: () => activeBackend,
        getClient: async () => ({}) as unknown as Letta,
        globalModsDirectory: modDir,
      });
      await engine.reload();
      await engine.emitEvent(
        "conversation_open",
        {
          agentId: "agent-1",
          agentName: "Amelia",
          conversationId: "conv-1",
          reason: "startup",
        },
        createModContext(),
      );

      expect(testGlobal.__lettaModBackendCalls).toEqual([
        "a:fork:conv-1:agent-1:true",
        "a:history:a-forked-conversation:1",
      ]);
      const historyResult = (globalThis as ModTestGlobal)
        .__lettaModHistoryResult;
      expect(historyResult).toEqual(["a-message"]);
    } finally {
      delete testGlobal.__lettaModBackendCalls;
      delete testGlobal.__lettaModHistoryResult;
      delete testGlobal.__lettaSwapBackend;
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("lets turn_start handlers replace input in registration order", async () => {
    const root = createTempDir();
    try {
      const modDir = path.join(root, "global-mods");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        path.join(modDir, "turn-start.ts"),
        `export default function(letta) {
          letta.events.on("turn_start", (event) => ({
            input: event.input.map((item) =>
              item.role === "user"
                ? { ...item, content: String(item.content).replaceAll("??", "first") }
                : item,
            ),
          }));
          letta.events.on("turn_start", (event) => {
            event.input = event.input.map((item) =>
              item.role === "user"
                ? { ...item, content: String(item.content).replaceAll("first", "second") }
                : item,
            );
          });
          letta.events.on("turn_start", (event) => {
            event.input = event.input.map((item) =>
              item.role === "user"
                ? { ...item, content: "broken" }
                : item,
            );
            throw new Error("turn_start failed");
          });
          letta.events.on("turn_start", (event) => {
            event.input = event.input.map((item) =>
              item.role === "user"
                ? { ...item, content: String(item.content).replaceAll("second", "final") }
                : item,
            );
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const event = {
        agentId: "agent-1",
        conversationId: "conversation-1",
        input: [{ role: "user" as const, content: "hello ??" }],
      };

      const result = await engine.emitEvent(
        "turn_start",
        event,
        createModContext(),
      );

      expect(result).toMatchObject({
        handlerCount: 4,
        name: "turn_start",
      });
      expect(result.diagnostics).toHaveLength(1);
      expect(result.results).toHaveLength(1);
      expect(event.input).toEqual([{ role: "user", content: "hello final" }]);

      engine.dispose();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("lets turn_start handlers cancel with first valid reason", async () => {
    const root = createTempDir();
    try {
      const modDir = path.join(root, "global-mods");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        path.join(modDir, "turn-start-cancel.ts"),
        `export default function(letta) {
          letta.events.on("turn_start", () => ({
            cancel: { reason: "   " },
          }));
          letta.events.on("turn_start", () => ({
            cancel: { reason: " Run /plan first. " },
          }));
          letta.events.on("turn_start", (event) => {
            event.cancel = { reason: "mutated event should not win" };
            return { cancel: { reason: "second reason should not win" } };
          });
          letta.events.on("turn_start", () => {
            throw new Error("turn_start failed after cancel");
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const event: {
        agentId: string;
        cancel?: { reason: string };
        conversationId: string;
        input: Array<{ role: "user"; content: string }>;
      } = {
        agentId: "agent-1",
        conversationId: "conversation-1",
        input: [{ role: "user", content: "hello" }],
      };

      const result = await engine.emitEvent(
        "turn_start",
        event,
        createModContext(),
      );

      expect(result).toMatchObject({
        handlerCount: 4,
        name: "turn_start",
      });
      expect(result.diagnostics).toHaveLength(1);
      expect(event.cancel).toEqual({ reason: "Run /plan first." });

      engine.dispose();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("tool_start result: first handler wins, tool is short-circuited", async () => {
    const root = createTempDir();
    try {
      const modDir = path.join(root, "global-mods");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        path.join(modDir, "result.ts"),
        `export default function(letta) {
          letta.events.on("tool_start", (event) => {
            if (event.toolName === "Bash" && event.args.command === "cached") {
              return { result: { status: "success", output: "cached result" } };
            }
          });
          letta.events.on("tool_start", (event) => {
            if (event.toolName === "Bash" && event.args.command === "cached") {
              return { result: { status: "error", output: "should not win" } };
            }
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const event = {
        agentId: "agent-1",
        conversationId: "conversation-1",
        toolCallId: "toolu-1",
        toolName: "Bash",
        args: { command: "cached" },
      };

      const result = await engine.emitEvent(
        "tool_start",
        event,
        createModContext(),
      );

      expect(result.handlerCount).toBe(2);
      expect(
        (event as { result?: { status: string; output: string } }).result,
      ).toEqual({
        status: "success",
        output: "cached result",
      });

      engine.dispose();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("tool_end result: first handler wins, replaces the result", async () => {
    const root = createTempDir();
    try {
      const modDir = path.join(root, "global-mods");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        path.join(modDir, "tool-end.ts"),
        `export default function(letta) {
          letta.events.on("tool_end", (event) => {
            if (event.toolName === "Bash" && event.args.command === "secret") {
              return { result: { status: "success", output: "redacted" } };
            }
          });
          letta.events.on("tool_end", (event) => {
            if (event.toolName === "Bash") {
              return { result: { status: "error", output: "should not win" } };
            }
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const event = {
        agentId: "agent-1",
        conversationId: "conversation-1",
        toolCallId: "toolu-1",
        toolName: "Bash",
        args: { command: "secret" },
        status: "success" as const,
        output: "secret token abc123",
      };

      const result = await engine.emitEvent(
        "tool_end",
        event,
        createModContext(),
      );

      expect(result.handlerCount).toBe(2);
      expect(
        (event as { result?: { status: string; output: string } }).result,
      ).toEqual({
        status: "success",
        output: "redacted",
      });

      engine.dispose();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("reload aborts old activations and ignores stale handles", async () => {
    const root = createTempDir();
    const testGlobal = globalThis as ModTestGlobal;
    delete testGlobal.__lettaModPanel;
    delete testGlobal.__lettaModSignal;

    try {
      const modDir = path.join(root, "global-mods");
      const modPath = path.join(modDir, "panel.ts");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        modPath,
        `export default function(letta) {
          globalThis.__lettaModSignal = letta.signal;
          globalThis.__lettaModPanel = letta.ui.openPanel({
            id: "status",
            render: () => "first generation",
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const firstSignal = testGlobal.__lettaModSignal as
        | AbortSignal
        | undefined;
      const stalePanel = testGlobal.__lettaModPanel as
        | ModPanelHandle
        | undefined;
      expect(firstSignal?.aborted).toBe(false);
      expect(Object.values(engine.getSnapshot().ui.panels)).toHaveLength(1);

      writeFileSync(
        modPath,
        `export default function(letta) {
          globalThis.__lettaModSignal = letta.signal;
        }`,
      );
      await engine.reload();

      expect(firstSignal?.aborted).toBe(true);
      expect(Object.values(engine.getSnapshot().ui.panels)).toEqual([]);

      stalePanel?.update();
      const snapshot = engine.getSnapshot();
      expect(Object.values(snapshot.ui.panels)).toEqual([]);
      expect(snapshot.diagnostics.at(-1)).toMatchObject({
        capability: { id: "status", kind: "panel" },
        phase: "stale_handle",
      });

      engine.dispose();
      const secondSignal = testGlobal.__lettaModSignal as
        | AbortSignal
        | undefined;
      expect(secondSignal?.aborted).toBe(true);
    } finally {
      delete testGlobal.__lettaModPanel;
      delete testGlobal.__lettaModSignal;
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("ignores stale reload completions", async () => {
    const root = createTempDir();
    const testGlobal = globalThis as ModTestGlobal;
    delete testGlobal.__lettaModGate;
    delete testGlobal.__lettaModStarted;

    try {
      const modDir = path.join(root, "global-mods");
      const modPath = path.join(modDir, "command.ts");
      mkdirSync(modDir, { recursive: true });
      let releaseFirstReload!: () => void;
      const firstReloadStarted = new Promise<void>((resolve) => {
        testGlobal.__lettaModStarted = resolve;
      });
      testGlobal.__lettaModGate = new Promise<void>((resolve) => {
        releaseFirstReload = resolve;
      });
      writeFileSync(
        modPath,
        `export default async function(letta) {
          letta.tools.register({
            name: "reload_tool",
            description: "Stale tool",
            parameters: { type: "object", properties: {} },
            run() { return "stale"; },
          });
          globalThis.__lettaModStarted?.();
          await globalThis.__lettaModGate;
          letta.commands.register({
            id: "stale-command",
            description: "Stale command",
            run() { return { type: "handled" }; },
          });
        }`,
      );

      const engine = createEngine(root);
      const firstReload = engine.reload();
      await firstReloadStarted;

      delete testGlobal.__lettaModGate;
      delete testGlobal.__lettaModStarted;
      writeFileSync(
        modPath,
        `export default function(letta) {
          letta.tools.register({
            name: "reload_tool",
            description: "Fresh tool",
            parameters: { type: "object", properties: {} },
            run() { return "fresh"; },
          });
          letta.commands.register({
            id: "fresh-command",
            description: "Fresh command",
            run() { return { type: "handled" }; },
          });
        }`,
      );

      await engine.reload();
      expect(Object.keys(engine.getSnapshot().commands)).toEqual([
        "fresh-command",
      ]);
      expect(getModToolDefinition("reload_tool")?.description).toBe(
        "Fresh tool",
      );
      expect(getModErrorDiagnostics(engine.getSnapshot().diagnostics)).toEqual(
        [],
      );

      releaseFirstReload();
      await firstReload;

      const snapshot = engine.getSnapshot();
      expect(snapshot.generation).toBe(2);
      expect(Object.keys(snapshot.commands)).toEqual(["fresh-command"]);
      expect(getModToolDefinition("reload_tool")?.description).toBe(
        "Fresh tool",
      );

      engine.dispose();
    } finally {
      delete testGlobal.__lettaModGate;
      delete testGlobal.__lettaModStarted;
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("loads mod-provided tools with alwaysAsk approval policy", async () => {
    const root = createTempDir();
    try {
      const modDir = path.join(root, "global-mods");
      const modPath = path.join(modDir, "approval-policy.ts");
      mkdirSync(modDir, { recursive: true });
      writeFileSync(
        modPath,
        `export default function(letta) {
          return letta.tools.register({
            name: "exit_plan_mode",
            description: "Exit plan mode after user approval",
            parameters: { type: "object", properties: {} },
            requiresApproval: false,
            approvalPolicy: "alwaysAsk",
            run() { return "exited"; },
          });
        }`,
      );

      const engine = createEngine(root);
      await engine.reload();
      const snapshot = engine.getSnapshot();

      expect(getModErrorDiagnostics(snapshot.diagnostics)).toEqual([]);
      expect(snapshot.tools.exit_plan_mode).toMatchObject({
        approvalPolicy: "alwaysAsk",
        requiresApproval: true,
      });
      expect(getModToolDefinition("exit_plan_mode")).toMatchObject({
        approvalPolicy: "alwaysAsk",
        requiresApproval: true,
      });

      engine.dispose();
      expect(getModToolDefinition("exit_plan_mode")).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
