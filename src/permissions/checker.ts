import { posix, resolve, win32 } from "node:path";
import { getCurrentAgentId } from "@/agent/context";
import { isBuiltinSubagent } from "@/agent/subagents";
import { runPermissionRequestHooks } from "@/hooks";
import {
  checkModPermissions,
  getAvailableModPermissionsRegistry,
  type ModPermissionDefinition,
} from "@/mods/permission-registry";
import {
  getAvailableModToolsRegistry,
  type ModToolDefinition,
  modToolApprovalPolicy,
} from "@/mods/tool-registry";
import type { ModContext } from "@/mods/types";
import { getRuntimeContext } from "@/runtime-context";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import {
  canonicalToolName,
  isShellToolName,
  toolNameForPermissionCheck,
} from "./canonical";
import { cliPermissions } from "./cli-permissions-instance";
import { evaluateCommandPolicyWriteGuard } from "./command-policy-write-guard";
import { evaluateCrossAgentGuard, extractFilePath } from "./cross-agent-guard";
import { destructiveCommandHazard } from "./destructive-command";
import {
  extraShellRuleCommands,
  hasInteractiveStdinInput,
  hasShellRule,
  skipsShellAutoAllow,
} from "./exec-shell-permissions";
import { expandPathArgs } from "./file-path-args";
import { evaluateFilePolicyGuard } from "./file-policy-guard";
import {
  isWholeShellGrant,
  type MatcherOptions,
  matchBashAllowRules,
  matchesBashPattern,
  matchesFilePattern,
  matchesToolPattern,
} from "./matcher";
import { isOwnMemoryWrite, targetsLettaFiles } from "./memory-write-allowance";
import { permissionMode } from "./mode";
import {
  formatBlockedCommandMessage,
  getBlockedCommands,
  matchCommandInput,
} from "./org-command-policy";
import { isMemoryDirCommand, isReadOnlyShellCommand } from "./read-only-shell";
import { sessionPermissions } from "./session";
import type {
  PermissionCheckResult,
  PermissionCheckTrace,
  PermissionDecision,
  PermissionEngine,
  PermissionRules,
  PermissionTraceEvent,
} from "./types";
import { evaluateWorkspaceSandboxGuard } from "./workspace-sandbox";

const WORKING_DIRECTORY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "ListDir",
  "ViewImage",
  "ReadLSP",
];
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "ListDir"];

type ToolArgs = Record<string, unknown>;

interface ModPermissionCheckOptions {
  conversationId?: string | null;
  modContext?: ModContext | null;
  phase?: "approval" | "execution";
  toolCallId?: string | null;
}

function envFlagEnabled(name: string): boolean {
  const value = process.env[name];
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true";
}

function isPermissionsV2Enabled(): boolean {
  const value = process.env.LETTA_PERMISSIONS_V2;
  if (!value) return true;
  return !(value === "0" || value.toLowerCase() === "false");
}

function shouldAttachTrace(result: PermissionCheckResult): boolean {
  if (envFlagEnabled("LETTA_PERMISSION_TRACE_ALL")) {
    return true;
  }
  if (!envFlagEnabled("LETTA_PERMISSION_TRACE")) {
    return false;
  }
  return (
    result.decision === "ask" ||
    result.decision === "alwaysAsk" ||
    result.decision === "deny"
  );
}

export function checkPermission(
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string = process.cwd(),
  modeState?: PermissionModeState,
  agentId?: string,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
): PermissionCheckResult {
  const blocked = evaluateFilePolicyGuard(toolName, toolArgs, workingDirectory);
  if (blocked) return blocked;
  if (toolName === "TrustWorkspace") return { decision: "ask" };
  toolArgs = expandPathArgs(toolName, toolArgs, workingDirectory);
  const engine: PermissionEngine = isPermissionsV2Enabled() ? "v2" : "v1";
  const primary = checkPermissionForEngine(
    engine,
    toolName,
    toolArgs,
    permissions,
    workingDirectory,
    modeState,
    agentId,
    modTools,
  );

  let result: PermissionCheckResult = primary.result;
  const includeTrace = shouldAttachTrace(primary.result);
  if (includeTrace) {
    result = {
      ...result,
      trace: primary.trace,
    };
    console.error(
      `[permissions] trace ${JSON.stringify({
        toolName,
        engine,
        decision: primary.result.decision,
        matchedRule: primary.result.matchedRule,
        query: primary.trace.query,
        events: primary.trace.events,
      })}`,
    );
  }

  if (envFlagEnabled("LETTA_PERMISSIONS_DUAL_EVAL")) {
    const shadowEngine: PermissionEngine = engine === "v2" ? "v1" : "v2";
    const shadow = checkPermissionForEngine(
      shadowEngine,
      toolName,
      toolArgs,
      permissions,
      workingDirectory,
      modeState,
      agentId,
      modTools,
    );

    const mismatch =
      primary.result.decision !== shadow.result.decision ||
      primary.result.matchedRule !== shadow.result.matchedRule;

    if (mismatch) {
      console.error(
        `[permissions] dual-eval mismatch ${JSON.stringify({
          toolName,
          primary: {
            engine,
            decision: primary.result.decision,
            matchedRule: primary.result.matchedRule,
          },
          shadow: {
            engine: shadowEngine,
            decision: shadow.result.decision,
            matchedRule: shadow.result.matchedRule,
          },
        })}`,
      );
    }

    if (includeTrace && result.trace) {
      result.trace = {
        ...result.trace,
        shadow: {
          engine: shadowEngine,
          decision: shadow.result.decision,
          matchedRule: shadow.result.matchedRule,
        },
      };
    }
  }

  return result;
}

function createTrace(
  engine: PermissionEngine,
  toolName: string,
  canonicalTool: string,
  query: string,
): PermissionCheckTrace {
  return {
    engine,
    toolName,
    canonicalToolName: canonicalTool,
    query,
    events: [],
  };
}

function traceEvent(
  trace: PermissionCheckTrace,
  stage: string,
  message?: string,
  pattern?: string,
  matched?: boolean,
): void {
  const event: PermissionTraceEvent = { stage };
  if (message) event.message = message;
  if (pattern) event.pattern = pattern;
  if (matched !== undefined) event.matched = matched;
  trace.events.push(event);
}

function checkPermissionForEngine(
  engine: PermissionEngine,
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string,
  modeState?: PermissionModeState,
  agentId?: string,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
): { result: PermissionCheckResult; trace: PermissionCheckTrace } {
  const permissionToolName = toolNameForPermissionCheck(toolName, toolArgs);
  const canonicalTool = canonicalToolName(permissionToolName);
  const queryTool =
    (engine === "v2" || canonicalTool === "Bash") &&
    permissionToolName !== "write_stdin"
      ? canonicalTool
      : permissionToolName;
  const query = buildPermissionQuery(queryTool, toolArgs);
  const originalQueryTool =
    engine === "v2" ? canonicalToolName(toolName) : toolName;
  const originalQuery =
    permissionToolName === toolName
      ? query
      : buildPermissionQuery(originalQueryTool, toolArgs);
  const extraCommands =
    canonicalTool === "Bash" ? extraShellRuleCommands(toolName, toolArgs) : [];
  const matchesGuardRule = (pattern: string): boolean =>
    matchesPattern(
      permissionToolName,
      query,
      pattern,
      workingDirectory,
      engine,
      true,
    ) ||
    (permissionToolName !== toolName &&
      matchesPattern(
        toolName,
        originalQuery,
        pattern,
        workingDirectory,
        engine,
        true,
      )) ||
    extraCommands.some((command) =>
      matchesPattern(
        "Bash",
        `Bash(${command})`,
        pattern,
        workingDirectory,
        engine,
        true,
      ),
    );
  const trace = createTrace(engine, toolName, canonicalTool, query);
  if (canonicalTool === "Bash") {
    const match =
      matchCommandInput(toolArgs.command) ??
      matchCommandInput(toolArgs.cmd) ??
      extraCommands.map((command) => matchCommandInput(command)).find(Boolean);
    if (match) {
      const reason = formatBlockedCommandMessage(match);
      traceEvent(trace, "organization-command-policy", reason);
      return { result: { decision: "deny", reason }, trace };
    }
  }
  const policyWriteGuard = evaluateCommandPolicyWriteGuard(
    permissionToolName,
    toolArgs,
    workingDirectory,
  );
  if (policyWriteGuard) {
    traceEvent(trace, "organization-command-policy", policyWriteGuard.reason);
    return {
      result: { decision: "deny", ...policyWriteGuard },
      trace,
    };
  }
  const sessionRules = sessionPermissions.getRules();

  const workspaceGuardResult = evaluateWorkspaceSandboxGuard(
    permissionToolName,
    toolArgs,
    workingDirectory,
    getRuntimeContext()?.workspaceSandbox,
  );
  if (workspaceGuardResult) {
    traceEvent(trace, "workspace-sandbox", workspaceGuardResult.reason);
    return {
      result: {
        decision: "deny",
        matchedRule: workspaceGuardResult.matchedRule,
        reason: workspaceGuardResult.reason,
      },
      trace,
    };
  }

  const guardResult = evaluateCrossAgentGuard(
    permissionToolName,
    toolArgs,
    workingDirectory,
    { currentAgentId: agentId },
  );
  if (guardResult) {
    traceEvent(trace, "cross-agent-guard", guardResult.reason);
    return {
      result: {
        decision: "deny",
        matchedRule: guardResult.matchedRule,
        reason: guardResult.reason,
      },
      trace,
    };
  }

  if (permissions.deny) {
    for (const pattern of permissions.deny) {
      const matched = matchesGuardRule(pattern);
      traceEvent(trace, "deny-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "deny",
            matchedRule: pattern,
            reason: "Matched deny rule",
          },
          trace,
        };
      }
    }
  }

  const disallowedTools = cliPermissions.getDisallowedTools();
  for (const pattern of disallowedTools) {
    const matched = matchesGuardRule(pattern);
    traceEvent(trace, "cli-disallow-rule", undefined, pattern, matched);
    if (matched) {
      return {
        result: {
          decision: "deny",
          matchedRule: `${pattern} (CLI)`,
          reason: "Matched --disallowedTools flag",
        },
        trace,
      };
    }
  }

  if (sessionRules.alwaysAsk) {
    for (const pattern of sessionRules.alwaysAsk) {
      const matched = matchesGuardRule(pattern);
      traceEvent(trace, "session-always-ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "alwaysAsk",
            matchedRule: `${pattern} (session)`,
            reason: "Matched alwaysAsk rule",
          },
          trace,
        };
      }
    }
  }

  if (permissions.alwaysAsk) {
    for (const pattern of permissions.alwaysAsk) {
      const matched = matchesGuardRule(pattern);
      traceEvent(trace, "always-ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "alwaysAsk",
            matchedRule: pattern,
            reason: "Matched alwaysAsk rule",
          },
          trace,
        };
      }
    }
  }

  if (
    toolName === "write_stdin" &&
    hasInteractiveStdinInput(toolArgs) &&
    (hasShellRule(permissions.deny) ||
      hasShellRule(disallowedTools) ||
      getBlockedCommands().length > 0)
  ) {
    const reason = "Terminal input can run commands that shell rules block";
    traceEvent(trace, "write-stdin-guard", reason);
    return {
      result: { decision: "alwaysAsk", matchedRule: "write_stdin", reason },
      trace,
    };
  }

  if (modToolApprovalPolicy(toolName, modTools) === "alwaysAsk") {
    traceEvent(
      trace,
      "mod-tool-always-ask",
      "Mod tool requires explicit approval",
    );
    return {
      result: {
        decision: "alwaysAsk",
        matchedRule: `mod tool:${toolName}`,
        reason: "Mod tool requires explicit approval",
      },
      trace,
    };
  }

  const optOut = "LETTA_CODE_DISABLE_DESTRUCTIVE_COMMAND_GUARD";
  if (canonicalTool === "Bash" && !envFlagEnabled(optOut)) {
    const command = extractShellCommand({ command: toolArgs.command });
    const cwd =
      typeof toolArgs.workdir === "string"
        ? resolve(workingDirectory, toolArgs.workdir)
        : workingDirectory;
    const hazard =
      (command && destructiveCommandHazard(command, cwd)) ||
      (typeof toolArgs.cmd === "string" &&
        destructiveCommandHazard(toolArgs.cmd, cwd)) ||
      extraCommands
        .map((extra) => destructiveCommandHazard(extra, cwd))
        .find(Boolean);
    if (hazard) {
      const reason = `Blocked ${hazard}. To disable only this guard, start Letta Code with ${optOut}=1.`;
      traceEvent(trace, "destructive-command", reason);
      return {
        result: {
          decision: "deny",
          matchedRule: "destructive-command",
          reason,
        },
        trace,
      };
    }
  }

  const effectiveMode = modeState?.mode ?? permissionMode.getMode();
  const modeOverride = permissionMode.checkModeOverride(
    permissionToolName,
    effectiveMode,
  );
  if (
    modeOverride &&
    (effectiveMode !== "acceptEdits" ||
      !targetsLettaFiles(canonicalTool, toolArgs, workingDirectory))
  ) {
    const reason = `Permission mode: ${effectiveMode}`;
    traceEvent(trace, "mode-override", reason);
    return {
      result: {
        decision: modeOverride.decision,
        matchedRule: `${effectiveMode} mode`,
        reason,
      },
      trace,
    };
  }

  const allowSources = [
    [
      cliPermissions.getAllowedTools(),
      "cli-allow-rule",
      " (CLI)",
      "Matched --allowedTools flag",
    ],
    [
      sessionRules.allow,
      "session-allow-rule",
      " (session)",
      "Matched session allow rule",
    ],
    [permissions.allow, "allow-rule", "", "Matched allow rule"],
  ] as const;
  const findGrant = (
    includeSaved: boolean,
  ): PermissionCheckResult | undefined => {
    const sources = includeSaved ? allowSources : allowSources.slice(0, 2);
    if (!sources.some(([rules]) => rules?.length)) return undefined;
    const matchAllow = (
      candidate?: string,
    ): PermissionCheckResult | undefined => {
      for (const [rules, stage, suffix, reason] of sources) {
        for (const pattern of rules ?? []) {
          const matched =
            candidate === undefined
              ? isWholeShellGrant(pattern, permissionToolName, {
                  canonicalizeToolNames: engine === "v2",
                })
              : matchesPattern(
                  canonicalTool === "Bash" ? "Bash" : permissionToolName,
                  candidate,
                  pattern,
                  workingDirectory,
                  engine,
                  false,
                );
          traceEvent(trace, stage, undefined, pattern, matched);
          if (matched)
            return { decision: "allow", matchedRule: pattern + suffix, reason };
        }
      }
      return undefined;
    };
    if (canonicalTool !== "Bash") return matchAllow(query);
    return matchBashAllowRules(query, matchAllow, (segment) =>
      isReadOnlyShellCommand(segment, {
        allowedPathRoots: getAllowedShellPathRoots(
          permissions,
          workingDirectory,
        ),
      }),
    );
  };

  if (permissions.ask?.length) {
    const explicit = findGrant(false);
    if (explicit) return { result: explicit, trace };
    for (const pattern of permissions.ask) {
      const matched = matchesGuardRule(pattern);
      traceEvent(trace, "ask-rule", undefined, pattern, matched);
      if (matched) {
        return {
          result: {
            decision: "ask",
            matchedRule: pattern,
            reason: "Matched ask rule",
          },
          trace,
        };
      }
    }
  }
  const grant = findGrant(true);
  if (grant) return { result: grant, trace };

  const isStrictMode = effectiveMode === "strict";

  if (toolName === "Skill" && !isStrictMode) {
    traceEvent(trace, "skill-auto-allow", "Skill tool is always allowed");
    return {
      result: {
        decision: "allow",
        reason: "Skill tool is always allowed (read-only)",
      },
      trace,
    };
  }

  if (toolName === "Memory" && !isStrictMode) {
    traceEvent(trace, "memory-auto-allow", "Memory tool is always allowed");
    return {
      result: {
        decision: "allow",
        reason: "Memory tool is always allowed (reads own memory)",
      },
      trace,
    };
  }

  if (
    !isStrictMode &&
    isShellToolName(canonicalTool) &&
    !skipsShellAutoAllow(toolArgs)
  ) {
    const shellCommand = extractShellCommand(toolArgs);
    if (
      shellCommand &&
      isReadOnlyShellCommand(shellCommand, {
        allowedPathRoots: getAllowedShellPathRoots(
          permissions,
          workingDirectory,
        ),
      })
    ) {
      traceEvent(trace, "readonly-shell-auto-allow", "Read-only shell command");
      return {
        result: {
          decision: "allow",
          reason: "Read-only shell command",
        },
        trace,
      };
    }
    if (shellCommand) {
      try {
        const resolvedAgentId = agentId ?? getCurrentAgentId();
        if (isMemoryDirCommand(shellCommand, resolvedAgentId)) {
          traceEvent(
            trace,
            "memory-dir-auto-allow",
            "Agent memory directory operation",
          );
          return {
            result: {
              decision: "allow",
              reason: "Agent memory directory operation",
            },
            trace,
          };
        }
      } catch {
        traceEvent(trace, "memory-dir-check", "No agent context; skipped");
      }
    }
  }

  if (
    !isStrictMode &&
    isOwnMemoryWrite(canonicalTool, toolArgs, workingDirectory, agentId)
  ) {
    traceEvent(
      trace,
      "memory-dir-auto-allow",
      "Agent memory directory operation",
    );
    return {
      result: {
        decision: "allow",
        reason: "Agent memory directory operation",
      },
      trace,
    };
  }

  if (!isStrictMode && WORKING_DIRECTORY_TOOLS.includes(queryTool)) {
    const filePath = extractFilePath(toolArgs);
    if (
      filePath &&
      isWithinAllowedDirectories(filePath, permissions, workingDirectory)
    ) {
      traceEvent(
        trace,
        "working-directory-auto-allow",
        `Allowed path: ${filePath}`,
      );
      return {
        result: {
          decision: "allow",
          reason: "Within working directory",
        },
        trace,
      };
    }
  }

  const defaultDecision = getDefaultDecision(
    permissionToolName,
    workingDirectory,
    toolArgs,
    modTools,
    effectiveMode,
  );
  traceEvent(trace, "default-decision", `Default: ${defaultDecision}`);
  return {
    result: {
      decision: defaultDecision,
      reason: "Default behavior for tool",
    },
    trace,
  };
}

export function isPathWithin(
  child: string,
  root: string,
  pathImpl: typeof posix = process.platform === "win32" ? win32 : posix,
): boolean {
  const caseInsensitive = pathImpl === win32;
  const normalizedChild = caseInsensitive ? child.toLowerCase() : child;
  const normalizedRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = pathImpl.relative(normalizedRoot, normalizedChild);
  if (rel === "") {
    return true;
  }
  return (
    rel !== ".." &&
    !rel.startsWith(`..${pathImpl.sep}`) &&
    !pathImpl.isAbsolute(rel)
  );
}

function isWithinAllowedDirectories(
  filePath: string,
  permissions: PermissionRules,
  workingDirectory: string,
): boolean {
  const absolutePath = resolve(workingDirectory, filePath);

  if (isPathWithin(absolutePath, resolve(workingDirectory))) {
    return true;
  }

  if (permissions.additionalDirectories) {
    for (const dir of permissions.additionalDirectories) {
      const resolvedDir = resolve(workingDirectory, dir);
      if (isPathWithin(absolutePath, resolvedDir)) {
        return true;
      }
    }
  }

  return false;
}

function getAllowedShellPathRoots(
  permissions: PermissionRules,
  workingDirectory: string,
): string[] {
  const roots = [workingDirectory];

  if (permissions.additionalDirectories) {
    for (const dir of permissions.additionalDirectories) {
      roots.push(resolve(workingDirectory, dir));
    }
  }

  return roots;
}

function buildPermissionQuery(toolName: string, toolArgs: ToolArgs): string {
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
    case "Glob":
    case "Grep":
    case "ListDir": {
      const filePath = extractFilePath(toolArgs);
      return filePath ? `${toolName}(${filePath})` : toolName;
    }

    case "Bash":
    case "exec_command": {
      const command =
        typeof toolArgs.cmd === "string"
          ? toolArgs.cmd
          : typeof toolArgs.command === "string"
            ? toolArgs.command
            : Array.isArray(toolArgs.command)
              ? toolArgs.command.join(" ")
              : "";
      return `Bash(${command})`;
    }
    case "write_stdin":
      return "Bash(write_stdin)";

    default:
      return toolName;
  }
}

function extractShellCommand(toolArgs: ToolArgs): string | string[] | null {
  const cmd = toolArgs.cmd;
  if (typeof cmd === "string") {
    return cmd;
  }
  const command = toolArgs.command;
  if (typeof command === "string" || Array.isArray(command)) {
    return command;
  }
  return null;
}

function matchesPattern(
  toolName: string,
  query: string,
  pattern: string,
  workingDirectory: string,
  engine: PermissionEngine,
  matchAllShellSegments: boolean,
): boolean {
  const matcherOptions: MatcherOptions =
    engine === "v2"
      ? { canonicalizeToolNames: true, allowBareToolFallback: true }
      : { canonicalizeToolNames: false, allowBareToolFallback: false };
  const toolForMatch = engine === "v2" ? canonicalToolName(toolName) : toolName;
  if (FILE_TOOLS.includes(toolForMatch)) {
    return matchesFilePattern(query, pattern, workingDirectory, matcherOptions);
  }

  const shellTool = isShellToolName(toolName);
  if (toolForMatch === "Bash" || (engine === "v2" && shellTool)) {
    return matchesBashPattern(query, pattern, {
      ...matcherOptions,
      matchAllShellSegments,
    });
  }
  if (
    matchAllShellSegments &&
    shellTool &&
    matchesBashPattern(query, pattern, {
      ...matcherOptions,
      matchAllShellSegments,
    })
  ) {
    return true;
  }

  return matchesToolPattern(toolForMatch, pattern, matcherOptions);
}

const SAFE_AUTO_APPROVE_SUBAGENT_TYPES = new Set([
  "recall",
  "Recall",
  "reflection",
  "Reflection",
  "memory",
]);

function autoApproveCandidate(
  toolName: string,
  args?: ToolArgs,
): string | undefined {
  const name = args?.subagent_type;
  return (canonicalToolName(toolName) === "Agent" ||
    (toolName === "Task" &&
      args?.harness === undefined &&
      args?.computer === undefined)) &&
    args?.agent_id === undefined &&
    args?.conversation_id === undefined &&
    typeof name === "string" &&
    SAFE_AUTO_APPROVE_SUBAGENT_TYPES.has(name)
    ? name.toLowerCase()
    : undefined;
}

function getDefaultDecision(
  toolName: string,
  workingDirectory: string,
  toolArgs?: ToolArgs,
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
  mode?: string,
): PermissionDecision {
  if (mode === "strict") {
    return "ask";
  }

  const modApprovalPolicy = modToolApprovalPolicy(toolName, modTools);
  if (modApprovalPolicy !== undefined) {
    if (modApprovalPolicy === "auto") return "allow";
    if (modApprovalPolicy === "alwaysAsk") return "alwaysAsk";
    return "ask";
  }

  if (toolName === "write_stdin") {
    return toolArgs && hasInteractiveStdinInput(toolArgs) ? "ask" : "allow";
  }

  const autoAllowTools = [
    "Read",
    "Glob",
    "Grep",
    "LS",
    "UpdatePlan",
    "MessageChannel",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "ListAgents",
    "read_artifact_file",
    "write_artifact_file",
    "Wake",
    "WatchPR",
    "AskUserQuestion",
    "AskUserQuestionAsync",
  ];

  if (autoAllowTools.includes(toolName)) {
    return "allow";
  }

  const name = autoApproveCandidate(toolName, toolArgs);
  return name && isBuiltinSubagent(name, workingDirectory) ? "allow" : "ask";
}

export async function checkPermissionWithHooks(
  toolName: string,
  toolArgs: ToolArgs,
  permissions: PermissionRules,
  workingDirectory: string = process.cwd(),
  modeState?: PermissionModeState,
  agentId?: string,
  modPermissions: Map<
    string,
    ModPermissionDefinition
  > = getAvailableModPermissionsRegistry(),
  modTools: Map<string, ModToolDefinition> = getAvailableModToolsRegistry(),
  modPermissionOptions: ModPermissionCheckOptions = {},
): Promise<PermissionCheckResult> {
  toolArgs = expandPathArgs(toolName, toolArgs, workingDirectory);
  let result = checkPermission(
    toolName,
    toolArgs,
    permissions,
    workingDirectory,
    modeState,
    agentId,
    modTools,
  );

  if (toolName === "TrustWorkspace") return result;
  if (result.decision !== "deny") {
    const modDecision = await checkModPermissions(
      {
        agentId: agentId ?? null,
        conversationId: modPermissionOptions.conversationId ?? null,
        toolCallId: modPermissionOptions.toolCallId ?? null,
        toolName,
        args: toolArgs,
        cwd: workingDirectory,
        workingDirectory,
        permissionMode: modeState?.mode ?? permissionMode.getMode(),
        phase: modPermissionOptions.phase ?? "approval",
      },
      modPermissions,
      modPermissionOptions.modContext,
    );
    if (modDecision) {
      if (result.decision !== "alwaysAsk" || modDecision.decision === "deny") {
        result = {
          decision: modDecision.decision,
          matchedRule: modDecision.matchedRule,
          reason: modDecision.reason ?? `Matched ${modDecision.matchedRule}`,
        };
      }
    }
  }

  if (result.decision === "ask") {
    const hookResult = await runPermissionRequestHooks(
      toolName,
      toolArgs,
      "ask",
      undefined,
      workingDirectory,
      agentId,
    );

    if (hookResult.blocked) {
      const feedback = hookResult.feedback.join("\n") || "Denied by hook";
      return {
        decision: "deny",
        matchedRule: "PermissionRequest hook",
        reason: feedback,
      };
    }

    const anyHookAllowed = hookResult.results.some(
      (r) => r.exitCode === 0 && !r.timedOut && !r.error,
    );
    if (anyHookAllowed) {
      return {
        decision: "allow",
        matchedRule: "PermissionRequest hook",
        reason: "Allowed by hook",
      };
    }
  }

  return result;
}
