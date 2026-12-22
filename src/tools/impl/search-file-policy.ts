import { isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  FILE_POLICY_DENIAL,
  filePolicyRules,
  isPathBlocked,
} from "@/permissions/org-file-policy";
import { canonicalizeRoot } from "@/sandbox/spec";

function underRoot(root: string, path: string): string | undefined {
  const child = relative(root, path).replaceAll("\\", "/");
  return child === ".." || child.startsWith("../") || isAbsolute(child)
    ? undefined
    : child;
}

export function searchPolicyFlags(root: string, cwd: string): string[] {
  const rules = filePolicyRules();
  if (!rules.length) return [];
  if (isPathBlocked(root, rules)) throw new Error(FILE_POLICY_DENIAL);
  const base = canonicalizeRoot(root);
  const excludes = new Set<string>();
  for (const rule of rules) {
    if (rule.concrete) {
      const child = underRoot(base, canonicalizeRoot(rule.pattern));
      if (!child) continue;
      const lexical = join(root, child);
      const local = underRoot(cwd, lexical);
      if (local) excludes.add(`/${local}`);
      excludes.add(
        `**/${resolve(lexical).replaceAll("\\", "/").replace(/^\/+/, "")}`,
      );
      continue;
    }
    const pattern = rule.absolute ? posix.basename(rule.pattern) : rule.pattern;
    excludes.add(
      pattern.includes("/") && !pattern.startsWith("**/")
        ? `**/${pattern}`
        : pattern,
    );
  }
  const flags = ["--no-config", "--no-follow"];
  const flag = process.platform === "linux" ? "--glob" : "--iglob";
  for (const exclude of excludes) {
    const escaped = exclude.replace(/[\\[\]{}]/g, "\\$&");
    flags.push(flag, `!${escaped}`, flag, `!${escaped}/**`);
  }
  return flags;
}
