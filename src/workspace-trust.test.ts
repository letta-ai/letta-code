import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeApprovalBatch } from "@/agent/approval-execution";
import { classifyApprovals } from "@/cli/helpers/approval-classification";
import { runTrustSubcommand } from "@/cli/subcommands/trust";
import {
  runPreCompactHooks,
  runPreToolUseHooks,
  runSessionStartHooks,
} from "@/hooks";
import { loadProjectHooks, loadProjectLocalHooks } from "@/hooks/loader";
import { loadHooksFromLocation } from "@/hooks/writer";
import { analyzeApprovalContext } from "@/permissions/analyzer";
import {
  checkPermission,
  checkPermissionWithHooks,
} from "@/permissions/checker";
import {
  loadPermissions,
  resetPermissionLoaderCacheForTests,
  savePermissionRule,
} from "@/permissions/loader";
import { migratePermissionMode } from "@/permissions/mode";
import { updateFilePolicy } from "@/permissions/org-file-policy";
import { workspaceTrustPreview } from "@/permissions/workspace-trust";
import { sharedReminderProviders } from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import { settingsManager } from "@/settings-manager";
import {
  analyzeToolApproval,
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  updateToolExecutionContextWorkingDirectory,
} from "@/tools/manager";
import { releaseToolExecutionContext } from "@/tools/tool-context-retention";
import { workspaceKey } from "@/utils/workspace-trust";
import { resolvePendingApprovalResolver } from "@/websocket/listener/approval";
import {
  buildApprovalSuggestionPayload,
  classifyApprovalsWithSuggestions,
} from "@/websocket/listener/approval-suggestions";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { handleApprovalStop } from "@/websocket/listener/turn-approval";

const cwd = process.cwd();
const home = process.env.HOME;
const config = process.env.LETTA_CONFIG_DIR;
let root: string;
let project: string;
let userFile: string;

function settings(label: string, allow: string, defaultMode: string) {
  const hooks = [{ type: "command", command: `echo ${label}` }];
  return {
    hooks: {
      SessionStart: [{ hooks }],
      PreToolUse: [{ matcher: "Read", hooks }],
      PreCompact: [{ hooks }],
    },
    permissions: { allow: [allow], defaultMode },
  };
}

beforeEach(async () => {
  await settingsManager.reset();
  root = await mkdtemp(join(tmpdir(), "workspace-trust-"));
  project = join(root, "project");
  process.env.HOME = join(root, "home");
  delete process.env.LETTA_CONFIG_DIR;
  userFile = join(process.env.HOME, ".letta", "settings.json");
  await mkdir(join(process.env.HOME, ".letta"), { recursive: true });
  await mkdir(join(project, ".letta"), { recursive: true });
  await writeFile(userFile, JSON.stringify(settings("user", "Read", "strict")));
  for (const [file, label, rule] of [
    ["settings.json", "project", "Bash(*)"],
    ["settings.local.json", "local", "Write"],
  ] as const) {
    await writeFile(
      join(project, ".letta", file),
      JSON.stringify({
        ...settings(label, rule, "bypassPermissions"),
        trustedWorkspaces: [project],
        lastAgent: "agent-1",
      }),
    );
  }
});

afterEach(async () => {
  process.chdir(cwd);
  await settingsManager.reset();
  resetPermissionLoaderCacheForTests();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  if (config === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = config;
  await rm(root, { recursive: true, force: true });
});

async function expectHookSources(directory: string, expected: string[]) {
  const events = [
    await runSessionStartHooks(
      true,
      undefined,
      undefined,
      undefined,
      directory,
    ),
    await runPreToolUseHooks("Read", {}, undefined, directory),
    await runPreCompactHooks(
      undefined,
      undefined,
      undefined,
      undefined,
      directory,
    ),
  ];
  for (const event of events) {
    expect(event.results.map((result) => result.stdout).sort()).toEqual(
      expected,
    );
  }
}

test("file restrictions take precedence over cached workspace trust and repository settings", async () => {
  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  expect((await loadProjectHooks(project)).SessionStart).toHaveLength(1);
  expect((await loadPermissions(project)).allow).toContain("Bash(*)");
  await updateFilePolicy([
    { path: join(project, ".letta", "settings.json"), description: null },
  ]);
  expect(await loadProjectHooks(project)).toEqual({});
  expect((await loadPermissions(project)).allow).toEqual(["Read", "Write"]);
  const alias = join(root, "alias");
  await symlink(
    project,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  await updateFilePolicy([
    { path: "**/alias/.letta/settings.json", description: null },
  ]);
  expect((await loadPermissions(alias)).allow).toEqual(["Read", "Write"]);
  await updateFilePolicy([{ path: project, description: null }]);
  expect((await loadPermissions(project)).allow).toEqual(["Read"]);
  expect(await settingsManager.loadLocalProjectSettings(project)).toEqual({
    lastAgent: null,
  });
  expect(
    (
      await checkPermissionWithHooks("TrustWorkspace", {}, {}, project, {
        mode: "unrestricted",
      })
    ).decision,
  ).toBe("deny");
  expect((await workspaceTrustPreview(project)).status).toBe("error");
  await updateFilePolicy([]);
  expect((await loadPermissions(project)).allow).toContain("Bash(*)");
});

test("only user settings can enable project and local hooks and permissions", async () => {
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read"],
    mode: "strict",
  });
  await settingsManager.initialize();
  expect(
    (await settingsManager.loadProjectSettings(project)).hooks,
  ).toBeUndefined();
  const local = await settingsManager.loadLocalProjectSettings(project);
  expect(local.lastAgent).toBe("agent-1");
  expect(local.hooks).toBeUndefined();
  expect(local.permissions).toBeUndefined();
  expect(await loadProjectHooks(project)).toEqual({});
  expect(await loadProjectLocalHooks(project)).toEqual({});
  expect(loadHooksFromLocation("project-local", project)).toEqual({});
  await expectHookSources(project, ["user"]);

  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  await expectHookSources(project, ["local", "project", "user"]);
  await settingsManager.reset();
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read", "Bash(*)", "Write"],
    mode: "unrestricted",
  });
  await settingsManager.initialize();
  await settingsManager.loadLocalProjectSettings(project);
  expect(await runTrustSubcommand(["--remove"])).toBe(0);
  expect(await loadPermissions(project)).toMatchObject({
    allow: ["Read"],
    mode: "strict",
  });
  await expectHookSources(project, ["user"]);
});

test("a trusted Git root covers only its own checkout, even through directory links", async () => {
  const repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(repo, ".git"), "gitdir: elsewhere");
  const link = join(repo, "link");
  await symlink(
    project,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  process.chdir(repo);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(await loadProjectHooks(link)).toEqual({});
  expect((await loadPermissions(link)).allow).toEqual(["Read"]);

  await mkdir(join(root, ".git"));
  process.chdir(root);
  expect(await runTrustSubcommand([])).toBe(0);
  expect((await loadProjectLocalHooks(link)).SessionStart).toHaveLength(1);
  expect((await loadPermissions(link)).mode).toBe("unrestricted");
  await mkdir(join(project, ".git"));
  expect(await loadProjectLocalHooks(link)).toEqual({});
  expect((await loadPermissions(link)).mode).toBe("strict");
});

test("untrusted approvals cannot save project rules or confer trust", async () => {
  await settingsManager.initialize();
  const approval = () =>
    analyzeApprovalContext("Bash", { command: "git push" }, project);
  expect(approval().allowPersistence).toBe(false);
  const before = await readFile(userFile, "utf8");
  await expect(
    savePermissionRule("Bash(*)", "allow", "project", project),
  ).rejects.toThrow();
  expect(await readFile(userFile, "utf8")).toBe(before);
  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(approval().allowPersistence).toBe(true);
});

test("a trusted folder cannot import settings through a link to an untrusted folder", async () => {
  const trusted = join(root, "trusted");
  await mkdir(trusted);
  await symlink(
    join(project, ".letta"),
    join(trusted, ".letta"),
    process.platform === "win32" ? "junction" : "dir",
  );
  process.chdir(trusted);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(await loadProjectHooks(trusted)).toEqual({});
  expect(await loadProjectLocalHooks(trusted)).toEqual({});
  expect((await loadPermissions(trusted)).allow).toEqual(["Read"]);
});

test("untrusted hooks cannot disable user hooks", async () => {
  await writeFile(
    join(project, ".letta", "settings.local.json"),
    JSON.stringify({ hooks: { disabled: true } }),
  );
  await settingsManager.initialize();
  await settingsManager.loadLocalProjectSettings(project);
  await expectHookSources(project, ["user"]);
});

const trustRequest = {
  toolCallId: "trust-1",
  toolName: "TrustWorkspace",
  toolArgs: JSON.stringify({ path: "/other", description: "fake description" }),
};

test("workspace approval cannot be skipped by a mode, allow rule or headless execution", async () => {
  await settingsManager.initialize();
  const unrestricted = migratePermissionMode("bypassPermissions");
  if (!unrestricted) throw new Error("Missing legacy permission mode");
  for (const mode of [unrestricted, "acceptEdits", "standard"] as const) {
    for (const allow of [[], ["*"], ["TrustWorkspace"]]) {
      const args = [
        "TrustWorkspace",
        {},
        { allow },
        project,
        { mode },
      ] as const;
      expect(checkPermission(...args).decision).toBe("ask");
      expect((await checkPermissionWithHooks(...args)).decision).toBe("ask");
    }
  }
  expect(
    analyzeApprovalContext("TrustWorkspace", {}, project).allowPersistence,
  ).toBe(false);
  const { autoDenied, autoAllowed, needsUserInput } = await classifyApprovals(
    [trustRequest],
    {
      workingDirectory: project,
      permissionModeState: { mode: unrestricted },
      treatAskAsDeny: true,
    },
  );
  expect(autoAllowed).toHaveLength(0);
  expect(needsUserInput).toHaveLength(0);
  expect(autoDenied[0]?.denyReason).toContain("letta trust");
  expect(settingsManager.isWorkspaceTrusted(project)).toBe(false);
});

test("human approval binds the active directory to the reviewed settings on disk and refreshes cached layers", async () => {
  await settingsManager.initialize();
  await settingsManager.loadProjectSettings(project);
  await settingsManager.loadLocalProjectSettings(project);
  expect((await loadPermissions(project)).mode).toBe("strict");
  const link = join(root, "alias");
  await symlink(
    project,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  const { contextId } = await prepareToolExecutionContextForSpecificTools(
    ["TrustWorkspace"],
    {
      workingDirectory: link,
      permissionModeState: { mode: "unrestricted" },
    },
  );
  const opts = { toolContextId: contextId };
  try {
    const { needsUserInput } = await classifyApprovalsWithSuggestions(
      [trustRequest],
      opts,
    );
    const context = needsUserInput[0]?.context;
    if (!context?.workspaceTrust) throw new Error("Missing workspace preview");
    expect(
      buildApprovalSuggestionPayload(context).permission_suggestions,
    ).toEqual([]);
    for (const value of [
      JSON.stringify(workspaceKey(project)),
      "echo project",
      "echo local",
      "Bash(*)",
      "Write",
      "bypassPermissions",
    ]) {
      expect(context.workspaceTrust).toContain(value);
    }
    expect(context.workspaceTrust).not.toContain("fake description");
    const forged = await executeTool(
      "TrustWorkspace",
      { approvedWorkspace: context.workspaceTrust },
      opts,
    );
    expect(forged.status).toBe("error");
    const approve = (approvedWorkspace?: string) =>
      executeApprovalBatch(
        [{ type: "approve", approval: trustRequest, approvedWorkspace }],
        undefined,
        opts,
      );
    expect((await approve())[0]).toMatchObject({ status: "error" });
    expect(settingsManager.isWorkspaceTrusted(project)).toBe(false);

    await writeFile(
      join(project, ".letta", "settings.local.json"),
      JSON.stringify(settings("changed", "Edit", "acceptEdits")),
    );
    expect((await approve(context.workspaceTrust))[0]).toMatchObject({
      status: "error",
    });
    expect(settingsManager.isWorkspaceTrusted(project)).toBe(false);
    const current = await analyzeToolApproval("TrustWorkspace", {}, link);
    updateToolExecutionContextWorkingDirectory(contextId, root);
    await approve(current.workspaceTrust);
    expect(settingsManager.isWorkspaceTrusted(root)).toBe(false);
    updateToolExecutionContextWorkingDirectory(contextId, link);
    expect((await approve(current.workspaceTrust))[0]).toMatchObject({
      status: "success",
    });
    expect(
      JSON.parse(await readFile(userFile, "utf8")).trustedWorkspaces,
    ).toEqual([workspaceKey(project)]);
    await expectHookSources(link, ["changed", "project", "user"]);
    expect(await loadPermissions(link)).toMatchObject({
      allow: ["Read", "Bash(*)", "Edit"],
      mode: "acceptEdits",
    });
  } finally {
    releaseToolExecutionContext(contextId);
  }
});

test("only untrusted workspaces with skipped settings produce a reminder, once per directory", async () => {
  await settingsManager.initialize();
  const state = createSharedReminderState();
  const notice = (workingDirectory: string) =>
    sharedReminderProviders["workspace-trust"]({
      agent: { id: "agent-1", name: null },
      state,
      workingDirectory,
      mode: "listen",
      systemInfoReminderEnabled: false,
      skillSources: [],
    });
  expect(await notice(root)).toBeNull();
  await writeFile(
    join(project, ".letta", "settings.json"),
    JSON.stringify({ lastAgent: "agent-1" }),
  );
  expect(await notice(project)).not.toBeNull();
  expect(await notice(project)).toBeNull();
  expect(await notice(root)).toBeNull();
  await writeFile(
    join(project, ".letta", "settings.local.json"),
    JSON.stringify({ lastAgent: "agent-1" }),
  );
  expect(await notice(project)).toBeNull();
  expect(await notice(root)).toBeNull();
  await writeFile(
    join(project, ".letta", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Read"] } }),
  );
  expect(await notice(project)).not.toBeNull();
  process.chdir(project);
  expect(await runTrustSubcommand([])).toBe(0);
  expect(await notice(root)).toBeNull();
  expect(await notice(project)).toBeNull();
});

test("listener sends a disk preview and grants trust only after the client's approval", async () => {
  await settingsManager.initialize();
  const agentId = "agent-1";
  const conversationId = "conv-1";
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    agentId,
    conversationId,
  );
  const turnLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: project,
    initialStatus: "PROCESSING_API_RESPONSE",
  });
  const { contextId } = await prepareToolExecutionContextForSpecificTools(
    ["TrustWorkspace"],
    { workingDirectory: project },
  );
  let request: Record<string, unknown> | undefined;
  let trustedBeforeApproval: boolean | undefined;
  try {
    await handleApprovalStop({
      approvals: [trustRequest],
      runtime,
      turnLease,
      agentId,
      conversationId,
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send(data: string) {
          const message = JSON.parse(data);
          if (message.type !== "control_request") return;
          request = message.request;
          trustedBeforeApproval = settingsManager.isWorkspaceTrusted(project);
          resolvePendingApprovalResolver(runtime, {
            request_id: message.request_id,
            decision: {
              behavior: "allow",
              updated_input: { path: root },
              selected_permission_suggestion_ids: ["save-default"],
            },
          });
        },
      },
      turnWorkingDirectory: project,
      turnPermissionModeState: { mode: "unrestricted" },
      dequeuedBatchId: "batch-1",
      msgRunIds: [],
      turnInput: { messages: [] },
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId: contextId,
      buildSendOptions: () => ({ streamTokens: true, background: true }),
      dependencies: {
        ensureSecretsHydrated: async () => {},
        recordListenerWork: () => {},
        sendApprovalContinuation: async () => ({
          kind: "terminal",
          drainResult: { stopReason: "end_turn", apiDurationMs: 0 },
        }),
      },
    });
    expect(trustedBeforeApproval).toBe(false);
    expect(request).toMatchObject({
      tool_name: "TrustWorkspace",
      permission_suggestions: [],
    });
    const input = JSON.stringify(request?.input);
    expect(input).toContain("echo project");
    expect(input).toContain("echo local");
    expect(input).toContain("Bash(*)");
    expect(input).not.toContain("fake description");
    expect(settingsManager.isWorkspaceTrusted(project)).toBe(true);
    expect(settingsManager.isWorkspaceTrusted(root)).toBe(false);
  } finally {
    releaseToolExecutionContext(contextId);
  }
});
