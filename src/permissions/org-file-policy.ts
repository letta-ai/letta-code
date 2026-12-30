import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import {
  canonicalizeRoot,
  pathExpression,
  type SandboxBackend,
  type SandboxSpec,
} from "@/sandbox/spec";
import {
  canonicalize,
  projectSettingsPath,
  resolveGlobalConfigDir,
} from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";
import {
  canonicalizeWindowsAbsolutePath,
  isWindowsAbsolutePath,
  isWindowsContext,
} from "./matcher";
import { persistPolicy, readPolicy } from "./policy-store";

export interface BlockedPath {
  path: string;
  description: string | null;
}

export const FILE_POLICY_DENIAL = "Blocked by organization file policy";

export function parseBlockedPaths(value: unknown): BlockedPath[] | null {
  if (!Array.isArray(value)) return null;
  const entries = new Map<string, BlockedPath>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.path !== "string" ||
      !(item.description === null || typeof item.description === "string")
    )
      return null;
    const path = item.path.trim().replaceAll("\\", "/");
    if (
      !path ||
      /[\0\r\n]/.test(path) ||
      path.split("/").some((part) => part === ".." || part === ".") ||
      (path.startsWith("~") && !path.startsWith("~/"))
    )
      return null;
    entries.set(path, { path, description: item.description });
  }
  return [...entries.values()];
}

export function getFilePolicyPath(dir = resolveGlobalConfigDir()): string {
  return join(dir, "policy", "file-policy.json");
}

interface FilePolicy {
  dir: string;
  entries: BlockedPath[];
}

let active: FilePolicy | undefined;

function policy(): FilePolicy {
  const dir = resolveGlobalConfigDir();
  if (active?.dir === dir) return active;
  const entries = readPolicy(getFilePolicyPath(dir), parseBlockedPaths, "file");
  active = { dir, entries: entries ?? [] };
  return active;
}

export function getBlockedPaths(): readonly BlockedPath[] {
  return policy().entries;
}

export function isFilePolicyProtectionActive(): boolean {
  return getBlockedPaths().length > 0;
}

export async function updateFilePolicy(value: BlockedPath[]): Promise<void> {
  const dir = resolveGlobalConfigDir();
  const entries = parseBlockedPaths(value);
  if (!entries) throw new Error("Invalid organization file policy");
  active = { dir, entries };
  await persistPolicy(getFilePolicyPath(dir), entries);
}

function policyPath(path: string, windows: boolean): string {
  if (!windows) return resolve(path);
  const absolute = win32.resolve(canonicalizeWindowsAbsolutePath(path));
  return canonicalizeWindowsAbsolutePath(absolute).replace(/\/$/, "");
}

function realPolicyPath(path: string, windows: boolean): string {
  if (!windows) return canonicalizeRoot(path);
  if (process.platform !== "win32") return path;
  const native = canonicalize(path);
  if (native !== resolve(path) || path.startsWith("//"))
    return policyPath(native, true);
  return policyPath(canonicalizeRoot(path), true);
}

export interface FilePolicyRule {
  pattern: string;
  absolute: boolean;
  concrete: boolean;
  source: string;
  matcher: RegExp;
}

export function filePolicyRules(
  windows = process.platform === "win32",
  entries = getBlockedPaths(),
  home = process.env.HOME || homedir(),
): FilePolicyRule[] {
  const patterns = new Set<string>();
  for (const entry of entries) {
    const path = entry.path.replace(/(\/\*\*)+\/?$|\/+$/g, "") || "/";
    const expanded = entry.path.startsWith("~/")
      ? join(windows ? homedir() : home, path.slice(1))
      : path;
    const windowsAbsolute = isWindowsAbsolutePath(expanded);
    if (!windows && windowsAbsolute) continue;
    if (!isAbsolute(expanded) && !windowsAbsolute) {
      patterns.add(expanded);
      continue;
    }
    const absolute = policyPath(expanded, windows);
    patterns.add(absolute);
    patterns.add(realPolicyPath(absolute, windows));
  }
  return [...patterns].map((pattern) => {
    const absolute = isAbsolute(pattern) || isWindowsAbsolutePath(pattern);
    const source = pathExpression(pattern, {
      absolute,
      ignoreCase: process.platform === "darwin",
    });
    return {
      pattern,
      absolute,
      concrete: absolute && !/[?*]/.test(pattern),
      source,
      matcher: new RegExp(source, windows ? "i" : ""),
    };
  });
}

export function isPathBlocked(
  path: string,
  rules = filePolicyRules(isWindowsContext(path)),
): boolean {
  if (!rules.length) return false;
  const windows = isWindowsContext(path);
  const lexical = policyPath(path, windows);
  if (rules.some(({ matcher }) => matcher.test(lexical))) return true;
  const real = realPolicyPath(lexical, windows);
  return real !== lexical && rules.some(({ matcher }) => matcher.test(real));
}

export function assertPathAllowed(path: string): void {
  if (isPathBlocked(path)) throw new Error(FILE_POLICY_DENIAL);
}

export function blockedProjectSettings(
  directory: string,
  scope: "project" | "local",
): boolean {
  return isPathBlocked(
    join(
      directory,
      ".letta",
      scope === "project" ? "settings.json" : "settings.local.json",
    ),
  );
}

export function allowedProjectSettingsPath(
  directory: string,
  scope: "project" | "local",
) {
  if (blockedProjectSettings(directory, scope)) return undefined;
  const real = canonicalize(directory);
  if (real !== directory && blockedProjectSettings(real, scope))
    return undefined;
  return projectSettingsPath(real, scope);
}

export function fileSandboxRules(
  backend: SandboxBackend,
  configDir = resolveGlobalConfigDir(),
  home?: string,
):
  | Pick<SandboxSpec, "blockedPaths" | "blockedPathGlobs" | "fileBlocker">
  | undefined {
  const current = policy();
  const child =
    configDir !== current.dir
      ? readPolicy(getFilePolicyPath(configDir), parseBlockedPaths, "file")
      : undefined;
  if (!current.entries.length && !child?.length) return undefined;
  const rules = filePolicyRules();
  if (child) rules.push(...filePolicyRules(false, child, home));
  const blockedPaths = rules
    .filter((rule) => rule.concrete)
    .map((rule) => rule.pattern);
  if (backend === "seatbelt")
    return {
      blockedPaths,
      blockedPathGlobs: rules
        .filter((rule) => !rule.concrete)
        .map((rule) => rule.pattern),
    };
  if (!blockedPaths.length) return {};
  const roots = [...new Set(blockedPaths.map(canonicalizeRoot))];
  const outer = roots.filter(
    (path) =>
      !roots.some(
        (parent) =>
          parent !== path && (parent === "/" || path.startsWith(`${parent}/`)),
      ),
  );
  return {
    blockedPaths: outer,
    fileBlocker: join(
      current.entries.length ? current.dir : configDir,
      "policy",
      "blocked-file",
    ),
  };
}
