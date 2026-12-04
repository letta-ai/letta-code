import { isAbsolute, resolve } from "node:path";

import { getCurrentAgentId } from "@/agent/context";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import {
  expandMemoryPath,
  expandMemoryRootsWithWorktrees,
  normalizePathForCompare,
  resolveEffectiveHomeDir,
} from "./memory-perimeter";

interface MemoryPathResolutionOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface ResolveAllowedMemoryRootsOptions {
  env?: NodeJS.ProcessEnv;
  currentAgentId?: string | null;
  parentAgentId?: string | null;
  homeDir?: string;
}

export interface ResolvedMemoryRoots {
  roots: string[];
  primaryRoot: string | null;
  usedFallback: boolean;
}

export function normalizeMemoryPath(
  path: string,
  options?: MemoryPathResolutionOptions,
): string {
  return normalizePathForCompare(resolve(expandMemoryPath(path, options)));
}

export function resolveMemoryTargetPath(
  targetPath: string,
  workingDirectory: string,
  options: MemoryPathResolutionOptions = {},
): string | null {
  const trimmedPath = targetPath.trim();
  if (!trimmedPath) return null;

  const env = options.env ?? process.env;
  const homeDir = resolveEffectiveHomeDir(options);
  const homeExpanded = expandMemoryPath(trimmedPath, options);
  const envExpanded = homeExpanded.replace(
    /\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced?: string, unbraced?: string) => {
      const name = braced ?? unbraced ?? "";
      if (!name) return match;
      if (name === "HOME") return homeDir;
      const envValue = env[name]?.trim();
      return envValue || match;
    },
  );
  const expanded = expandMemoryPath(envExpanded, options);

  if (isAbsolute(expanded) || /^[a-zA-Z]:[\\/]/.test(expanded)) {
    return normalizeMemoryPath(expanded, options);
  }
  const expandedCwd = expandMemoryPath(workingDirectory, options);
  return normalizeMemoryPath(resolve(expandedCwd, expanded), options);
}

export function isPathWithinRoots(
  path: string,
  roots: string[],
  options?: MemoryPathResolutionOptions,
): boolean {
  const normalizedPath = normalizeMemoryPath(path, options);
  return roots.some((root) => {
    const normalizedRoot = normalizeMemoryPath(root, options);
    return (
      normalizedPath === normalizedRoot ||
      normalizedPath.startsWith(`${normalizedRoot}/`)
    );
  });
}

export function deriveAgentId(
  env: NodeJS.ProcessEnv,
  explicitAgentId?: string | null,
): string | null {
  const explicit = explicitAgentId?.trim();
  if (explicit) return explicit;

  try {
    const fromContext = getCurrentAgentId().trim();
    return fromContext || null;
  } catch {
    const envAgentId = (env.AGENT_ID || env.LETTA_AGENT_ID || "").trim();
    return envAgentId || null;
  }
}

function normalizeExpandedRoots(
  rawRoots: Iterable<string | null | undefined>,
  options: MemoryPathResolutionOptions,
): { roots: string[]; primaryRoot: string | null } {
  const expanded = expandMemoryRootsWithWorktrees(rawRoots, options).map((r) =>
    normalizePathForCompare(r),
  );
  return {
    roots: [...new Set(expanded)],
    primaryRoot: expanded[0] ?? null,
  };
}

export function resolveAllowedMemoryRoots(
  options: ResolveAllowedMemoryRootsOptions = {},
): ResolvedMemoryRoots {
  const env = options.env ?? process.env;
  const homeDir = resolveEffectiveHomeDir({ env, homeDir: options.homeDir });
  const pathOptions = { env, homeDir };

  const explicit = normalizeExpandedRoots(
    [env.MEMORY_DIR, env.LETTA_MEMORY_DIR],
    pathOptions,
  );
  if (explicit.roots.length > 0) {
    return {
      roots: explicit.roots,
      primaryRoot: explicit.primaryRoot,
      usedFallback: false,
    };
  }

  const currentAgentId = deriveAgentId(env, options.currentAgentId);
  const envParentId =
    env.LETTA_CODE_AGENT_ROLE === "subagent" ? env.LETTA_PARENT_AGENT_ID : "";
  const parentAgentId =
    (options.parentAgentId || envParentId || "").trim() || null;

  const fallbackCandidates: string[] = [];
  if (currentAgentId) {
    fallbackCandidates.push(
      getScopedMemoryFilesystemRoot(currentAgentId, { homeDir, env }),
    );
  }
  if (parentAgentId && parentAgentId !== currentAgentId) {
    fallbackCandidates.push(
      getScopedMemoryFilesystemRoot(parentAgentId, { homeDir, env }),
    );
  }

  const fallback = normalizeExpandedRoots(fallbackCandidates, pathOptions);
  return {
    roots: fallback.roots,
    primaryRoot: fallback.primaryRoot,
    usedFallback: fallback.roots.length > 0,
  };
}
