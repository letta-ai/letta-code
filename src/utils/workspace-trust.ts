import { dirname, isAbsolute, join, resolve } from "node:path";
import { exists } from "./fs";
import { canonicalize } from "./settings-path";

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function trustedWorkspacePaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (path): path is string => typeof path === "string" && isAbsolute(path),
    )
    .map((path) => pathKey(resolve(path)));
}

export function workspaceKey(workingDirectory: string): string {
  return pathKey(canonicalize(workingDirectory));
}

export function matchesTrustedWorkspace(
  workingDirectory: string,
  trustedWorkspaces: unknown,
): boolean {
  const trusted = trustedWorkspacePaths(trustedWorkspaces);
  if (!trusted.length) return false;

  let directory = canonicalize(workingDirectory);
  if (trusted.includes(pathKey(directory))) return true;
  while (true) {
    if (exists(join(directory, ".git")))
      return trusted.includes(pathKey(directory));
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

export function projectView<
  T extends {
    hooks?: unknown;
    permissions?: unknown;
    trustedWorkspaces?: unknown;
  },
>(settings: T, trusted: boolean): T {
  const view = { ...settings };
  delete view.trustedWorkspaces;
  if (!trusted) {
    delete view.hooks;
    delete view.permissions;
  }
  return view;
}
