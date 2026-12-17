import { existsSync } from "node:fs";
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

  if (spec.filesystem.defaultWrite === "allow") {
    for (const root of spec.filesystem.noUnlinkLiterals ?? []) {
      args.push("--bind-try", root, root);
    }
  }

  const maskedRoots: string[] = [];
  for (const rule of getOrderedSandboxPathRules(spec.filesystem)) {
    switch (rule.kind) {
      case "deny": {
        const exists = options?.pathExists
          ? options.pathExists(rule.root)
          : existsSync(rule.root);
        if (!exists) break;
        args.push("--tmpfs", rule.root);
        maskedRoots.push(rule.root);
        break;
      }
      case "readonly":
        args.push("--ro-bind-try", rule.root, rule.root);
        break;
      case "writable":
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

  for (const root of maskedRoots) {
    args.push("--remount-ro", root);
  }

  if (options?.chdir) {
    args.push("--chdir", canonicalizeRoot(options.chdir));
  }

  return args;
}
