import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  deriveSelfAgentRootsForTrees,
  getCrossBackendAgentsTreeRoots,
} from "@/permissions/memory-perimeter";
import { canonicalizeRoot, SANDBOX_SCRATCH_DIR_ENV } from "@/sandbox/spec";
import { resolveGlobalConfigDir } from "@/utils/settings-path";

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatGitConfigString(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function toGitConfigPath(filePath: string): string {
  const forward = filePath.replace(/\\/g, "/");
  const normalizedDrive = /^[a-z]:\//.test(forward)
    ? `${forward[0]?.toUpperCase()}${forward.slice(1)}`
    : forward;
  if (normalizedDrive === "/" || /^[A-Za-z]:\/$/.test(normalizedDrive)) {
    return normalizedDrive;
  }
  return normalizedDrive.replace(/\/+$/, "");
}

function isSafeGitdirScopeRoot(normalizedPath: string): boolean {
  return (
    normalizedPath.length > 0 &&
    normalizedPath !== "/" &&
    !/^[A-Za-z]:\/?$/.test(normalizedPath)
  );
}

function readWorktreeGitDir(dir: string): string | null {
  try {
    const dotGitPath = join(dir, ".git");
    if (!existsSync(dotGitPath) || !statSync(dotGitPath).isFile()) {
      return null;
    }
    const content = readFileSync(dotGitPath, "utf8");
    const match = content.match(/^gitdir:\s*(.+)$/m);
    const target = match?.[1]?.trim();
    if (!target) {
      return null;
    }
    return resolve(dir, target);
  } catch {
    return null;
  }
}

function isPathCoveredByRoots(
  candidate: string,
  roots: ReadonlySet<string>,
): boolean {
  const lowerCandidate = candidate.toLowerCase();
  for (const root of roots) {
    const lowerRoot = root.toLowerCase();
    if (
      lowerCandidate === lowerRoot ||
      lowerCandidate.startsWith(`${lowerRoot}/`)
    ) {
      return true;
    }
  }
  return false;
}

function resolveNativeRealpath(rawPath: string): string | null {
  if (typeof realpathSync.native !== "function") {
    return null;
  }
  const abs = resolve(rawPath);
  let current = abs;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    tail.unshift(basename(current));
    current = parent;
  }
  try {
    const real = realpathSync.native(current);
    return tail.length > 0 ? join(real, ...tail) : real;
  } catch {
    return null;
  }
}

function addPathVariants(out: Set<string>, rawPath: string): void {
  const candidates = [canonicalizeRoot(rawPath), resolve(rawPath)];
  const nativeReal = resolveNativeRealpath(rawPath);
  if (nativeReal) {
    candidates.push(nativeReal);
  }

  for (const candidate of candidates) {
    const normalized = toGitConfigPath(candidate);
    if (isSafeGitdirScopeRoot(normalized)) {
      out.add(normalized);
    }
  }
}

function resolveMemoryGitdirRoots(
  memoryDirs: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const fallbackHome = env.HOME || env.USERPROFILE || homedir();
  const baseAgentsTreeRoots = getCrossBackendAgentsTreeRoots({
    env,
    homeDir: fallbackHome,
  });
  const agentsTreeRoots = new Set<string>(baseAgentsTreeRoots);
  for (const root of baseAgentsTreeRoots) {
    const nativeReal = resolveNativeRealpath(root);
    if (nativeReal) {
      agentsTreeRoots.add(nativeReal);
    }
  }
  const agentsTreeRootList = [...agentsTreeRoots];
  const out = new Set<string>();

  for (const rawDir of memoryDirs) {
    const trimmed = rawDir.trim();
    if (!trimmed) continue;

    const selfRoots = deriveSelfAgentRootsForTrees(
      [trimmed],
      agentsTreeRootList,
    );
    for (const root of selfRoots) {
      addPathVariants(out, root);
    }

    const worktreeGitDir = readWorktreeGitDir(trimmed);
    if (worktreeGitDir) {
      const normalizedWorktreeGitDir = toGitConfigPath(
        canonicalizeRoot(worktreeGitDir),
      );
      if (
        isSafeGitdirScopeRoot(normalizedWorktreeGitDir) &&
        !isPathCoveredByRoots(normalizedWorktreeGitDir, out)
      ) {
        addPathVariants(out, worktreeGitDir);
      }
    }
  }

  return [...out];
}

function ensureMemoryGitIdentityConfigFile(params: {
  authorName: string;
  authorEmail: string;
  env: NodeJS.ProcessEnv;
}): string | null {
  const name = sanitizeSingleLine(params.authorName);
  const email = sanitizeSingleLine(params.authorEmail);
  if (!name || !email) {
    return null;
  }

  const content = [
    "[user]",
    `\tname = ${formatGitConfigString(name)}`,
    `\temail = ${formatGitConfigString(email)}`,
    "[commit]",
    "\tgpgsign = false",
    "",
  ].join("\n");

  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const scratchDir = params.env[SANDBOX_SCRATCH_DIR_ENV]?.trim();
  const identitiesDir = scratchDir
    ? join(scratchDir, "git-identities")
    : join(
        resolveGlobalConfigDir(
          params.env,
          params.env.HOME || params.env.USERPROFILE || homedir(),
        ),
        "git-identities",
      );
  const filePath = join(identitiesDir, `id-${hash}.gitconfig`);

  if (!existsSync(filePath)) {
    mkdirSync(identitiesDir, { recursive: true });
    const tmpPath = join(
      identitiesDir,
      `id-${hash}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    writeFileSync(tmpPath, content, "utf8");
    try {
      renameSync(tmpPath, filePath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {}
      if (!existsSync(filePath)) {
        throw error;
      }
    }
  }

  try {
    const resolvedPath =
      typeof realpathSync.native === "function"
        ? realpathSync.native(filePath)
        : realpathSync(filePath);
    return toGitConfigPath(resolvedPath);
  } catch {
    return toGitConfigPath(filePath);
  }
}

export interface ApplyMemoryGitIdentityEnvParams {
  env: NodeJS.ProcessEnv;
  authorName: string;
  authorEmail: string;
  memoryDirs: string[];
  appendGitConfig: (env: NodeJS.ProcessEnv, key: string, value: string) => void;
}

export function applyMemoryGitIdentityEnv(
  params: ApplyMemoryGitIdentityEnvParams,
): void {
  if (params.memoryDirs.length === 0) {
    return;
  }

  try {
    const roots = resolveMemoryGitdirRoots(params.memoryDirs, params.env);
    if (roots.length === 0) {
      return;
    }
    const configPath = ensureMemoryGitIdentityConfigFile({
      authorName: params.authorName,
      authorEmail: params.authorEmail,
      env: params.env,
    });
    if (!configPath) {
      return;
    }
    for (const root of roots) {
      params.appendGitConfig(
        params.env,
        `includeIf.gitdir/i:${root}/.path`,
        configPath,
      );
    }
  } catch {}
}
