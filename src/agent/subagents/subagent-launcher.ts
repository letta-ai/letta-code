import { ACTING_USER_ID_ENV } from "@/agent/acting-user";
import { type BackendMode, getLocalBackendStorageDir } from "@/backend";
import { getLocalBackendMemoryFilesystemRoot } from "@/backend/local/paths";
import {
  LETTA_MOD_CAPABILITY_PROFILE_ENV,
  PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
} from "@/mods/capabilities";
import { resolveSandboxScratchDir } from "@/permissions/memory-perimeter";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import {
  readSubagentDepth,
  SUBAGENT_DEPTH_ENV,
} from "@/utils/subagent-depth-env";
import {
  LISTENER_CONNECTION_ENV,
  SUBAGENT_LAUNCH_ENV,
  SUBAGENT_LAUNCH_PROFILE_ENV,
  SUBAGENT_NAME_ENV,
  SUBAGENT_SUMMARY_ENV,
} from "@/utils/subagent-launch-marker";
import { getActiveRuntime } from "@/websocket/listener/runtime";
import type {
  SubagentLaunchProfile,
  SubagentMemoryScope,
  SubagentSandboxProfile,
} from ".";
import { MEMORY_WORKER_SESSION_ENV } from "./memory-worker-session";
import {
  type ParentModelLimits,
  SUBAGENT_MODEL_LIMITS_ENV,
} from "./subagent-model";

export function resolveSubagentWorkingDirectory(
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = getCurrentWorkingDirectory(),
  options: {
    subagentType?: string;
    launchProfile?: SubagentLaunchProfile;
    inheritedPrimaryRoot?: string | null;
    memoryScope?: SubagentMemoryScope;
  } = {},
): string {
  if (
    options.subagentType === "reflection" &&
    options.launchProfile === "memory-subagent" &&
    options.memoryScope
  ) {
    return env.USER_CWD || fallbackCwd;
  }

  if (
    options.subagentType !== "reflection" &&
    options.launchProfile === "memory-subagent" &&
    options.memoryScope?.primaryRoot
  ) {
    return options.memoryScope.primaryRoot;
  }

  const primaryRoot =
    options.memoryScope?.primaryRoot ?? options.inheritedPrimaryRoot;
  if (
    options.subagentType === "reflection" &&
    options.launchProfile === "memory-subagent" &&
    primaryRoot
  ) {
    return primaryRoot;
  }

  return env.USER_CWD || fallbackCwd;
}

export interface ComposeSubagentChildEnvOptions {
  parentProcessEnv: NodeJS.ProcessEnv;
  listenerConnectionId?: string | null;
  backendMode?: BackendMode;
  localBackendStorageDir?: string | null;
  parentAgentId: string | undefined;
  parentConversationId?: string;
  parentModelLimits?: ParentModelLimits;
  subagentType?: string;
  launchProfile: SubagentLaunchProfile | undefined;
  sandbox?: SubagentSandboxProfile;
  inheritedPrimaryRoot: string | null;
  memoryScope?: SubagentMemoryScope;
  inheritedApiKey?: string | null;
  inheritedBaseUrl?: string | null;
  actingUserId?: string | null;
  transcriptPath?: string | null;
  subagentName?: string;
  subagentSummary?: string;
  subagentId?: string;
}

function isSandboxedSubagent(
  sandbox: SubagentSandboxProfile | undefined,
): boolean {
  return sandbox !== undefined && sandbox !== "none";
}

function resolveMemorySubagentScratchpad(
  parentProcessEnv: NodeJS.ProcessEnv,
  subagentId?: string,
): string {
  const configuredScratchpad = parentProcessEnv.LETTA_SCRATCHPAD;
  if (configuredScratchpad?.trim()) {
    return configuredScratchpad;
  }

  return resolveSandboxScratchDir({
    runId: subagentId,
    env: parentProcessEnv,
  });
}

export function composeSubagentChildEnv(
  options: ComposeSubagentChildEnvOptions,
): NodeJS.ProcessEnv {
  const {
    parentProcessEnv,
    listenerConnectionId,
    backendMode,
    localBackendStorageDir,
    parentAgentId,
    subagentType,
    launchProfile,
    inheritedPrimaryRoot,
    memoryScope,
    inheritedApiKey,
    inheritedBaseUrl,
    actingUserId,
    transcriptPath,
  } = options;

  const childEnv: NodeJS.ProcessEnv = {
    ...parentProcessEnv,
    ...(inheritedApiKey && { LETTA_API_KEY: inheritedApiKey }),
    ...(inheritedBaseUrl && { LETTA_BASE_URL: inheritedBaseUrl }),
    DISABLE_AUTOUPDATER: "1",
    LETTA_CODE_AGENT_ROLE: "subagent",
    [MEMORY_WORKER_SESSION_ENV]: subagentType === "memory" ? "1" : undefined,
    [SUBAGENT_LAUNCH_ENV]: "1",
    [SUBAGENT_LAUNCH_PROFILE_ENV]: launchProfile ?? "default",
    ...((subagentType === "reflection" || subagentType === "memory") && {
      [LETTA_MOD_CAPABILITY_PROFILE_ENV]: PROVIDERS_ONLY_MOD_CAPABILITY_PROFILE,
    }),
    LETTA_PARENT_AGENT_ID: parentAgentId,
    LETTA_PARENT_CONVERSATION_ID: options.parentConversationId,
    [SUBAGENT_MODEL_LIMITS_ENV]: options.parentModelLimits
      ? JSON.stringify(options.parentModelLimits)
      : undefined,
    [SUBAGENT_SUMMARY_ENV]: options.subagentSummary,
    [SUBAGENT_DEPTH_ENV]: String(readSubagentDepth(parentProcessEnv) + 1),
    ...(transcriptPath && { TRANSCRIPT_PATH: transcriptPath }),
  };

  if (actingUserId) childEnv[ACTING_USER_ID_ENV] = actingUserId;
  else if (actingUserId === null) delete childEnv[ACTING_USER_ID_ENV];
  delete childEnv[SUBAGENT_NAME_ENV];
  if (options.subagentName) childEnv[SUBAGENT_NAME_ENV] = options.subagentName;

  if (backendMode === "local") {
    childEnv.LETTA_LOCAL_BACKEND_EXPERIMENTAL = "1";
    if (localBackendStorageDir) {
      childEnv.LETTA_LOCAL_BACKEND_DIR = localBackendStorageDir;
    }
  } else if (backendMode === "api") {
    childEnv.LETTA_LOCAL_BACKEND_EXPERIMENTAL = "0";
  }

  if (launchProfile === "memory-subagent") {
    delete childEnv[LISTENER_CONNECTION_ENV];
    childEnv.LETTA_SCRATCHPAD = resolveMemorySubagentScratchpad(
      parentProcessEnv,
      options.subagentId,
    );
    const primaryRoot = memoryScope?.primaryRoot ?? inheritedPrimaryRoot;
    if (primaryRoot) {
      childEnv.MEMORY_DIR = primaryRoot;
      childEnv.LETTA_MEMORY_DIR = primaryRoot;
    } else {
      delete childEnv.MEMORY_DIR;
      delete childEnv.LETTA_MEMORY_DIR;
    }
  } else if (isSandboxedSubagent(options.sandbox)) {
    delete childEnv[LISTENER_CONNECTION_ENV];
  } else if (listenerConnectionId?.startsWith("conn-")) {
    childEnv[LISTENER_CONNECTION_ENV] = listenerConnectionId;
  } else if (
    isUnattachedListenerLaunch({
      listenerConnectionId,
      launchProfile,
      sandbox: options.sandbox,
      listenerConnectionCount: getActiveRuntime()?.connections.size ?? 0,
    })
  ) {
    trackBoundaryError({
      errorType: "subagent_launch_missing_listener_connection",
      error: new Error(
        "Subagent launched in a listener without its connection",
      ),
      context: "subagent_launch",
    });
  }

  return childEnv;
}

export function isUnattachedListenerLaunch(options: {
  listenerConnectionId?: string | null;
  launchProfile?: string;
  sandbox?: SubagentSandboxProfile;
  listenerConnectionCount: number;
}): boolean {
  return (
    !options.listenerConnectionId &&
    options.launchProfile !== "memory-subagent" &&
    !isSandboxedSubagent(options.sandbox) &&
    options.listenerConnectionCount > 0
  );
}

export function shouldLaunchThroughListener(options: {
  launchProfile?: string;
  sandbox?: SubagentSandboxProfile;
  cloudBackend: boolean;
  connectionId?: string;
  computer?: string;
  ephemeral?: boolean;
}): boolean {
  if (options.ephemeral && options.computer)
    throw new Error(
      "Ephemeral conversations cannot be routed to a Cloud computer",
    );
  if (options.launchProfile === "memory-subagent") {
    if (options.computer)
      throw new Error(
        "Memory subagents must run in their confined local process, not through a computer listener",
      );
    return false;
  }
  if (!options.computer && isSandboxedSubagent(options.sandbox)) {
    return false;
  }
  return (
    Boolean(options.computer) ||
    (options.cloudBackend && Boolean(options.connectionId))
  );
}

export function resolveSubagentInheritedPrimaryRoot(options: {
  backendMode: BackendMode;
  parentAgentId: string | undefined;
  inheritedPrimaryRoot: string | null;
  localBackendStorageDir?: string | null;
}): string | null {
  if (options.backendMode === "local" && options.parentAgentId) {
    return getLocalBackendMemoryFilesystemRoot(
      options.parentAgentId,
      options.localBackendStorageDir ?? getLocalBackendStorageDir(),
    );
  }
  return options.inheritedPrimaryRoot;
}
