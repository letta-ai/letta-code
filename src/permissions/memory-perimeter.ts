import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { canonicalizeRoot } from "@/sandbox/spec";
import {
  getLocalBackendCrossAgentTreeRoot,
  LOCAL_BACKEND_DIR_ENV,
} from "@/utils/local-backend-paths";
import {
  hasGlobalConfigDirOverride,
  resolveGlobalConfigDir,
} from "@/utils/settings-path";
import { TRANSCRIPT_ROOT_ENV } from "@/utils/transcript-paths";

interface CrossBackendAgentsTreeRootsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  localBackendStorageDir?: string | null;
}

interface CrossAgentPerimeterOptions
  extends CrossBackendAgentsTreeRootsOptions {
  transcriptRoot?: string | null;
}

interface AllowedTranscriptReadonlyRootsOptions
  extends CrossAgentPerimeterOptions {
  agentIds?: Iterable<string>;
  memoryRoots?: string[];
  agentsTreeRoots?: string[];
  transcriptTreeRoots?: string[];
  transcriptPath?: string | null;
  platform?: NodeJS.Platform;
}

interface SandboxScratchDirOptions {
  runId?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveEffectiveHomeDir(
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): string {
  const env = options.env ?? process.env;
  return (
    options.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    homedir()
  );
}

function isCaseInsensitivePlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "darwin" || platform === "win32";
}

export function normalizePathForCompare(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.length === 0 ? "/" : normalized;
}

function foldPathForPlatform(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizePathForCompare(path);
  return isCaseInsensitivePlatform(platform)
    ? normalized.toLowerCase()
    : normalized;
}

export function isWithinRoot(
  path: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = foldPathForPlatform(path, platform);
  const r = foldPathForPlatform(root, platform);
  if (r === "/") return p.startsWith("/");
  return p === r || p.startsWith(`${r}/`);
}

function isAncestorOfRoot(
  path: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = foldPathForPlatform(path, platform);
  const r = foldPathForPlatform(root, platform);
  if (p === r) return false;
  const prefix = p === "/" ? "/" : `${p}/`;
  return r.startsWith(prefix);
}

function isTreeOrAncestorOfTree(
  path: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  return roots.some(
    (tree) =>
      foldPathForPlatform(path, platform) ===
        foldPathForPlatform(tree, platform) ||
      isAncestorOfRoot(path, tree, platform),
  );
}

function expandPrefixedRoot(
  candidate: string,
  prefix: string,
  root: string,
): string | null {
  if (candidate === prefix) {
    return resolve(root);
  }
  if (
    candidate.startsWith(`${prefix}/`) ||
    candidate.startsWith(`${prefix}\\`)
  ) {
    const rest = candidate.slice(prefix.length + 1);
    const normalizedRest =
      candidate[prefix.length] === "\\" ? rest.replace(/\\/g, "/") : rest;
    return resolve(root, normalizedRest);
  }
  return null;
}

export function expandMemoryPath(
  path: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): string {
  const value = path.trim();
  if (!value) return value;

  const env = options.env ?? process.env;
  const homeDir = resolveEffectiveHomeDir(options);
  const configDir = env.LETTA_CONFIG_DIR?.trim();
  const candidate =
    value.startsWith('"') && value.length > 1
      ? value.slice(1).replace(/"$/, "")
      : value;

  for (const prefix of ["~", "$HOME", `\${HOME}`]) {
    const expanded = expandPrefixedRoot(candidate, prefix, homeDir);
    if (expanded !== null) {
      return expanded;
    }
  }

  if (configDir) {
    for (const prefix of ["$LETTA_CONFIG_DIR", `\${LETTA_CONFIG_DIR}`]) {
      const expanded = expandPrefixedRoot(candidate, prefix, configDir);
      if (expanded !== null) {
        return expanded;
      }
    }
  }

  return value;
}

export function expandMemoryRootsWithWorktrees(
  rawRoots: Iterable<string | null | undefined>,
  options: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    cwd?: string;
    includeWorktrees?: boolean;
  } = {},
): string[] {
  const roots = new Set<string>();
  const includeWorktrees = options.includeWorktrees ?? true;
  for (const raw of rawRoots) {
    if (!raw?.trim()) continue;
    const expandedPath = expandMemoryPath(raw, options);
    const expanded = options.cwd
      ? resolve(options.cwd, expandedPath)
      : resolve(expandedPath);
    roots.add(expanded);
    if (includeWorktrees && basename(expanded) === "memory") {
      roots.add(join(dirname(expanded), "memory-worktrees"));
    }
  }
  return [...roots];
}

function resolvePrimaryConfigDir(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const resolvedHome = resolveEffectiveHomeDir({ env, homeDir });
  return homeDir === undefined || hasGlobalConfigDirOverride(env)
    ? resolveGlobalConfigDir(env, resolvedHome)
    : join(homeDir, ".letta");
}

function resolveConfigRoots(
  options: CrossBackendAgentsTreeRootsOptions = {},
): string[] {
  const env = options.env ?? process.env;
  const resolvedHome = resolveEffectiveHomeDir(options);
  return [
    ...new Set<string>([
      resolvePrimaryConfigDir(options.homeDir, env),
      join(resolvedHome, ".letta"),
    ]),
  ];
}

function sortTreesDeepestFirst(trees: string[]): string[] {
  return [...new Set(trees.map(canonicalizeRoot))].sort(
    (a, b) => b.length - a.length,
  );
}

export function safePathSegment(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").trim();
  if (!sanitized || sanitized === "." || sanitized === "..") return null;
  return sanitized;
}

export function getLettaHomeRoot(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return canonicalizeRoot(resolvePrimaryConfigDir(homeDir, env));
}

export function getCrossBackendAgentsTreeRoots(
  options: CrossBackendAgentsTreeRootsOptions = {},
): string[] {
  const env = options.env ?? process.env;
  const roots = new Set<string>();

  for (const configRoot of resolveConfigRoots(options)) {
    roots.add(canonicalizeRoot(join(configRoot, "agents")));
    roots.add(
      canonicalizeRoot(
        getLocalBackendCrossAgentTreeRoot(join(configRoot, "lc-local-backend")),
      ),
    );
  }

  for (const dir of [
    env[LOCAL_BACKEND_DIR_ENV]?.trim(),
    options.localBackendStorageDir?.trim(),
  ]) {
    if (dir) {
      roots.add(canonicalizeRoot(getLocalBackendCrossAgentTreeRoot(dir)));
    }
  }

  return [...roots];
}

export function getTranscriptTreeRoots(
  options: CrossAgentPerimeterOptions = {},
): string[] {
  const env = options.env ?? process.env;
  const roots = new Set<string>();

  for (const configRoot of resolveConfigRoots(options)) {
    roots.add(canonicalizeRoot(join(configRoot, "transcripts")));
  }

  for (const dir of [
    env[TRANSCRIPT_ROOT_ENV]?.trim(),
    options.transcriptRoot?.trim(),
  ]) {
    if (dir) {
      roots.add(canonicalizeRoot(dir));
    }
  }

  return [...roots];
}

export function getCrossAgentDeniedRoots(
  options: CrossAgentPerimeterOptions = {},
): string[] {
  return [
    ...new Set([
      ...getCrossBackendAgentsTreeRoots(options),
      ...getTranscriptTreeRoots(options),
    ]),
  ];
}

function getAgentTranscriptRoots(
  agentIds: Iterable<string>,
  transcriptTrees: string[],
): string[] {
  const out = new Set<string>();
  for (const agentId of agentIds) {
    const segment = safePathSegment(agentId);
    if (!segment) continue;
    for (const tree of transcriptTrees) {
      out.add(canonicalizeRoot(join(tree, segment)));
    }
  }
  return [...out];
}

function deriveAgentIdsFromMemoryRoots(
  memoryRoots: string[],
  agentsTreeRoots: string[],
  platform?: NodeJS.Platform,
): string[] {
  const canonicalTrees = sortTreesDeepestFirst(agentsTreeRoots);
  const ids = new Set<string>();

  for (const root of memoryRoots) {
    if (!root || !root.trim()) continue;
    const canon = canonicalizeRoot(root);
    const containingTree = canonicalTrees.find(
      (tree) =>
        foldPathForPlatform(canon, platform) !==
          foldPathForPlatform(tree, platform) &&
        isWithinRoot(canon, tree, platform),
    );
    if (!containingTree) continue;
    const rest = canon.slice(containingTree.length + 1);
    const slash = rest.indexOf("/");
    const id = slash === -1 ? rest : rest.slice(0, slash);
    const segment = safePathSegment(id);
    if (segment) ids.add(segment);
  }

  return [...ids];
}

export function deriveSelfAgentRootsForTrees(
  memoryRoots: string[],
  agentsTreeRoots: string[] = getCrossBackendAgentsTreeRoots(),
): string[] {
  const canonicalTrees = sortTreesDeepestFirst(agentsTreeRoots);
  const out = new Set<string>();

  for (const root of memoryRoots) {
    if (!root || !root.trim()) continue;
    const canon = canonicalizeRoot(root);
    const containingTree = canonicalTrees.find(
      (tree) => canon !== tree && isWithinRoot(canon, tree),
    );
    if (containingTree) {
      const leaf = basename(canon);
      const parentLeaf = basename(dirname(canon));
      const collapsed =
        leaf === "memory" || leaf === "memory-worktrees"
          ? dirname(canon)
          : parentLeaf === "memory-worktrees" ||
              (parentLeaf === "memory" && leaf === ".git")
            ? dirname(dirname(canon))
            : canon;
      const collapsedIsSafe =
        collapsed !== containingTree &&
        isWithinRoot(collapsed, containingTree) &&
        !canonicalTrees.includes(collapsed);
      if (collapsedIsSafe) {
        out.add(collapsed);
      } else if (!canonicalTrees.includes(canon)) {
        out.add(canon);
      }
      continue;
    }
    if (!isTreeOrAncestorOfTree(canon, canonicalTrees)) {
      out.add(canon);
    }
  }

  return [...out];
}

export function deriveWritableMemoryRootsForTrees(
  memoryRoots: string[],
  agentsTreeRoots: string[] = getCrossBackendAgentsTreeRoots(),
): string[] {
  const canonicalTrees = [...new Set(agentsTreeRoots.map(canonicalizeRoot))];
  const out = new Set<string>();

  for (const root of memoryRoots) {
    if (!root || !root.trim()) continue;
    const canon = canonicalizeRoot(root);
    const isExactDeniedTree = canonicalTrees.includes(canon);
    const isInsideDeniedTree = canonicalTrees.some(
      (tree) => canon !== tree && isWithinRoot(canon, tree),
    );

    if (
      !isExactDeniedTree &&
      (isInsideDeniedTree || !isTreeOrAncestorOfTree(canon, canonicalTrees))
    ) {
      out.add(canon);
    }
  }

  return [...out];
}

export function deriveAllowedTranscriptReadonlyRoots(
  options: AllowedTranscriptReadonlyRootsOptions = {},
): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform;
  const agentsTreeRoots = options.agentsTreeRoots
    ? [...new Set(options.agentsTreeRoots.map(canonicalizeRoot))]
    : getCrossBackendAgentsTreeRoots(options);
  const transcriptTreeRoots = options.transcriptTreeRoots
    ? [...new Set(options.transcriptTreeRoots.map(canonicalizeRoot))]
    : getTranscriptTreeRoots(options);
  const allDeniedTrees = [
    ...new Set([...agentsTreeRoots, ...transcriptTreeRoots]),
  ];

  const agentIds = new Set<string>();
  if (options.agentIds) {
    for (const id of options.agentIds) {
      const segment = safePathSegment(id);
      if (segment) agentIds.add(segment);
    }
  }
  for (const id of deriveAgentIdsFromMemoryRoots(
    options.memoryRoots ?? [],
    agentsTreeRoots,
    platform,
  )) {
    agentIds.add(id);
  }

  const out = new Set<string>(
    getAgentTranscriptRoots(agentIds, transcriptTreeRoots),
  );

  const explicitTranscriptPath =
    options.transcriptPath === null
      ? undefined
      : options.transcriptPath?.trim() || env.TRANSCRIPT_PATH?.trim();
  if (explicitTranscriptPath) {
    const canonPath = canonicalizeRoot(explicitTranscriptPath);
    const insideAgentsTree = agentsTreeRoots.some((tree) =>
      isWithinRoot(canonPath, tree, platform),
    );
    const alreadyCoveredByAgentTranscriptRoot = [...out].some(
      (allowedRoot) =>
        isWithinRoot(canonPath, allowedRoot, platform) &&
        !allDeniedTrees.some(
          (tree) =>
            foldPathForPlatform(tree, platform) !==
              foldPathForPlatform(allowedRoot, platform) &&
            isWithinRoot(tree, allowedRoot, platform) &&
            isWithinRoot(canonPath, tree, platform),
        ),
    );
    if (
      !insideAgentsTree &&
      !isTreeOrAncestorOfTree(canonPath, allDeniedTrees, platform) &&
      !alreadyCoveredByAgentTranscriptRoot
    ) {
      out.add(canonPath);
    }
  }

  return [...out];
}

export function getSandboxScratchBaseDir(
  options: Omit<SandboxScratchDirOptions, "runId"> = {},
): string {
  return canonicalizeRoot(
    join(
      resolvePrimaryConfigDir(options.homeDir, options.env),
      "tmp",
      "sandbox",
    ),
  );
}

export function resolveSandboxScratchDir(
  options: SandboxScratchDirOptions = {},
): string {
  const segment =
    (options.runId ? safePathSegment(options.runId) : null) ?? randomUUID();
  return canonicalizeRoot(join(getSandboxScratchBaseDir(options), segment));
}
