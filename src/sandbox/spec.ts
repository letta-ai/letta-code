import { existsSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve,
  win32,
} from "node:path";

export type SandboxBackend = "seatbelt" | "bwrap";
export type SandboxEnforcement = "fail-closed" | "best-effort";

export const SANDBOX_ENV_VAR = "LETTA_SANDBOX";
export const SANDBOX_SCRATCH_DIR_ENV = "LETTA_SANDBOX_SCRATCH_DIR";
export const SANDBOX_READONLY_CONFIG_ENV = "LETTA_SANDBOX_READONLY_CONFIG";
export const SANDBOX_READONLY_MEMORY_ENV = "LETTA_SANDBOX_READONLY_MEMORY";

export interface SandboxFilesystemSpec {
  defaultWrite: "allow" | "deny";
  baseWritableRoots: string[];
  deniedRoots: string[];
  readonlyRoots: string[];
  writableRoots: string[];
  ensureWritableRoots?: string[];
  noUnlinkLiterals?: string[];
}

export interface SandboxProcessSpec {
  isolatePid: boolean;
  newSession: boolean;
  dieWithParent?: boolean;
}

export interface SandboxSpec {
  blockedPaths?: string[];
  fileBlocker?: string;
  blockedPathGlobs?: string[];
  deniedExecutables?: string[];
  deniedExecutablePaths?: { path: string; target: string; blocker: string }[];
  enforcement: SandboxEnforcement;
  filesystem: SandboxFilesystemSpec;
  process: SandboxProcessSpec;
}

interface BuildSandboxFilesystemOptions {
  defaultWrite?: "allow" | "deny";
  baseWritableRoots?: string[];
  deniedRoots?: string[];
  readonlyRoots?: string[];
  writableRoots?: string[];
  ensureWritableRoots?: string[];
  noUnlinkLiterals?: string[];
}

interface BuildSandboxProcessOptions {
  isolatePid?: boolean;
  newSession?: boolean;
  dieWithParent?: boolean;
}

interface BuildSandboxSpecOptions {
  deniedExecutables?: string[];
  enforcement?: SandboxEnforcement;
  filesystem?: BuildSandboxFilesystemOptions;
  process?: BuildSandboxProcessOptions;
}

type SandboxPathRuleKind = "deny" | "readonly" | "writable";

interface SandboxPathRule {
  kind: SandboxPathRuleKind;
  root: string;
  index: number;
}

export function pathExpression(
  pattern: string,
  {
    absolute,
    ignoreCase,
    exact,
  }: { absolute: boolean; ignoreCase: boolean; exact?: boolean },
): string {
  let source = absolute ? "^" : "/";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern.charAt(i);
    if (pattern.startsWith("**/", i)) {
      source += "(.*/)?";
      i += 2;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (ignoreCase && /[a-z]/i.test(char)) {
      source += `[${char.toLowerCase()}${char.toUpperCase()}]`;
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    }
  }
  if (exact) return `${source}$`;
  return source + (pattern === "/" ? "" : "(/|$)");
}

export function normalizeSandboxPath(path: string): string {
  const trimmed = path.trim();
  const absolute =
    posix.isAbsolute(trimmed) || win32.isAbsolute(trimmed)
      ? trimmed
      : posix.resolve("/", trimmed);
  const forward = posix.normalize(absolute.replace(/\\/g, "/"));
  return forward.replace(/\/+$/, "") || "/";
}

export function canonicalizeRoot(input: string): string {
  const trimmed = input.trim();
  const abs = isAbsolute(trimmed) ? trimmed : resolve(trimmed);

  let dir = abs;
  const tail: string[] = [];
  while (!existsSync(dir)) {
    tail.unshift(basename(dir));
    const parent = dirname(dir);
    if (parent === dir) {
      return normalizeSandboxPath(abs);
    }
    dir = parent;
  }

  try {
    const real = realpathSync(dir);
    return normalizeSandboxPath(tail.length ? join(real, ...tail) : real);
  } catch {
    return normalizeSandboxPath(abs);
  }
}

function canonicalizeRoots(roots: string[] | undefined): string[] {
  if (!roots?.length) return [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || !root.trim()) continue;
    seen.add(canonicalizeRoot(root));
  }
  return [...seen];
}

export function buildSandboxSpec(
  options: BuildSandboxSpecOptions = {},
): SandboxSpec {
  const fsOptions = options.filesystem ?? {};
  const processOptions = options.process ?? {};
  return {
    ...(options.deniedExecutables?.length && {
      deniedExecutables: options.deniedExecutables,
    }),
    enforcement: options.enforcement ?? "fail-closed",
    filesystem: {
      defaultWrite: fsOptions.defaultWrite ?? "deny",
      baseWritableRoots: canonicalizeRoots(fsOptions.baseWritableRoots),
      deniedRoots: canonicalizeRoots(fsOptions.deniedRoots),
      readonlyRoots: canonicalizeRoots(fsOptions.readonlyRoots),
      writableRoots: canonicalizeRoots(fsOptions.writableRoots),
      ensureWritableRoots: canonicalizeRoots(fsOptions.ensureWritableRoots),
      ...(fsOptions.noUnlinkLiterals?.length
        ? { noUnlinkLiterals: canonicalizeRoots(fsOptions.noUnlinkLiterals) }
        : {}),
    },
    process: {
      isolatePid: processOptions.isolatePid ?? false,
      newSession: processOptions.newSession ?? false,
      ...(processOptions.dieWithParent !== undefined
        ? { dieWithParent: processOptions.dieWithParent }
        : {}),
    },
  };
}

export function getOrderedSandboxPathRules(
  filesystem: Pick<
    SandboxFilesystemSpec,
    "deniedRoots" | "readonlyRoots" | "writableRoots"
  >,
): SandboxPathRule[] {
  const rules: SandboxPathRule[] = [];
  const append = (kind: SandboxPathRuleKind, roots: string[]) => {
    roots.forEach((root, index) => {
      rules.push({ kind, root, index });
    });
  };

  append("deny", filesystem.deniedRoots);
  append("readonly", filesystem.readonlyRoots);
  append("writable", filesystem.writableRoots);

  const samePathPriority: Record<SandboxPathRuleKind, number> = {
    readonly: 0,
    writable: 1,
    deny: 2,
  };
  const depth = (root: string) => root.split("/").filter(Boolean).length;

  return rules.sort((a, b) => {
    const depthDifference = depth(a.root) - depth(b.root);
    if (depthDifference !== 0) return depthDifference;
    if (a.root !== b.root) return a.root < b.root ? -1 : 1;
    return samePathPriority[a.kind] - samePathPriority[b.kind];
  });
}
