import { statSync } from "node:fs";
import { access, constants, lstat } from "node:fs/promises";
import { posix } from "node:path";
import {
  canonicalizeRoot,
  getOrderedSandboxPathRules,
  type SandboxSpec,
} from "./spec";

export const BWRAP_BIN = "bwrap";

interface BuildBwrapArgsOptions {
  pathExists?: (path: string) => boolean;
  chdir?: string;
}

export function* blockedPathChecks(
  path: string,
): Generator<{ path: string; mode?: number }, boolean, boolean> {
  let current = path;
  while (true) {
    try {
      yield {
        path: current,
        mode:
          current === path ? constants.F_OK : constants.W_OK | constants.X_OK,
      };
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EROFS" || code === "ENOTDIR")
        return false;
      if (code !== "ENOENT" || current === posix.dirname(current)) throw error;
      try {
        if (yield { path: current }) return false;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
          throw statError;
      }
      current = posix.dirname(current);
    }
  }
}

export async function canMountBlockedPath(path: string): Promise<boolean> {
  const checks = blockedPathChecks(path);
  let step = checks.next();
  while (!step.done) {
    const { path, mode } = step.value;
    try {
      if (mode !== undefined) await access(path, mode);
      step = checks.next(
        mode === undefined && (await lstat(path)).isSymbolicLink(),
      );
    } catch (error) {
      step = checks.throw(error);
    }
  }
  return step.value;
}

function planBlockedMounts(spec: SandboxSpec) {
  const pins = new Set<string>();
  const creatable = new Set<string>();
  if (!spec.blockedPaths?.length) return { pins, creatable };
  const writable = new Map<string, boolean>([
    ["/", spec.filesystem.defaultWrite === "allow"],
    ["/proc", false],
    ["/dev", spec.filesystem.defaultWrite === "allow"],
  ]);
  for (const base of spec.filesystem.baseWritableRoots)
    writable.set(base, true);
  for (const rule of getOrderedSandboxPathRules(spec.filesystem)) {
    writable.set(rule.root, rule.kind === "writable");
  }
  for (const root of spec.blockedPaths) {
    const dirs: string[] = [];
    let dir = posix.dirname(root);
    while (!writable.has(dir) && dir !== ".") {
      dirs.push(dir);
      dir = posix.dirname(dir);
    }
    if (!writable.get(dir)) continue;
    creatable.add(root);
    for (const parent of dirs) pins.add(parent);
  }
  return { pins, creatable };
}

export function buildBwrapArgs(
  spec: SandboxSpec,
  options?: BuildBwrapArgsOptions,
): string[] {
  const args: string[] = ["--unshare-user"];

  if (spec.process.isolatePid) {
    args.push("--unshare-pid");
    if (spec.process.newSession) {
      args.push("--new-session");
    }
  }

  if (spec.process.dieWithParent !== false) {
    args.push("--die-with-parent");
  }

  const preserveHostDev =
    spec.filesystem.defaultWrite === "allow" &&
    spec.filesystem.baseWritableRoots.length === 0 &&
    spec.filesystem.deniedRoots.length === 0 &&
    spec.filesystem.writableRoots.length === 0;
  if (preserveHostDev) {
    args.push("--dev-bind", "/", "/");
  } else {
    args.push(
      spec.filesystem.defaultWrite === "deny" ? "--ro-bind" : "--bind",
      "/",
      "/",
    );
    args.push("--dev", "/dev");
  }
  args.push("--proc", "/proc");

  for (const root of spec.filesystem.baseWritableRoots) {
    args.push("--bind-try", root, root);
  }

  const noUnlink =
    spec.filesystem.defaultWrite === "allow"
      ? (spec.filesystem.noUnlinkLiterals ?? [])
      : [];
  const { pins, creatable } = planBlockedMounts(spec);
  const maskedRoots: string[] = [];
  function mask(root: string, create = false) {
    const stats = options?.pathExists
      ? undefined
      : statSync(root, { throwIfNoEntry: false });
    const exists = options?.pathExists ? options.pathExists(root) : !!stats;
    if (!exists && !create) return;
    if (!exists || (stats && !stats.isDirectory())) {
      args.push("--ro-bind", spec.fileBlocker ?? "/dev/null", root);
    } else {
      args.push("--tmpfs", root);
      maskedRoots.push(root);
    }
  }

  const rules = getOrderedSandboxPathRules({
    ...spec.filesystem,
    writableRoots: [
      ...new Set([...spec.filesystem.writableRoots, ...pins, ...noUnlink]),
    ],
  });
  for (const rule of rules) {
    switch (rule.kind) {
      case "deny": {
        mask(rule.root);
        break;
      }
      case "readonly":
        args.push("--ro-bind-try", rule.root, rule.root);
        break;
      case "writable":
        if (pins.has(rule.root))
          args.push("--perms", "0700", "--dir", rule.root);
        args.push("--bind-try", rule.root, rule.root);
        break;
    }
  }

  const mounted = new Set<string>();
  for (const { target, blocker } of spec.deniedExecutablePaths ?? []) {
    if (mounted.has(target)) continue;
    args.push("--ro-bind", blocker, target);
    mounted.add(target);
  }

  for (const root of spec.blockedPaths ?? []) mask(root, creatable.has(root));
  for (const root of maskedRoots) {
    args.push("--remount-ro", root);
  }

  if (options?.chdir) {
    args.push("--chdir", canonicalizeRoot(options.chdir));
  }

  return args;
}
