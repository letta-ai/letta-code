import { getOrderedSandboxPathRules, type SandboxSpec } from "./spec";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

interface SeatbeltDefine {
  name: string;
  value: string;
}

export function buildSeatbeltProfile(spec: SandboxSpec): {
  profile: string;
  defines: SeatbeltDefine[];
} {
  const defines: SeatbeltDefine[] = [];
  const lines: string[] = ["(version 1)", "(allow default)"];

  if (spec.filesystem.defaultWrite === "deny") {
    lines.push('(deny file-write* (subpath "/"))');
    lines.push('(allow file-write* (subpath "/dev"))');
    spec.filesystem.baseWritableRoots.forEach((root, i) => {
      const name = `BASEWRITABLE_${i}`;
      defines.push({ name, value: root });
      lines.push(`(allow file-write* (subpath (param "${name}")))`);
    });
  }

  for (const rule of getOrderedSandboxPathRules(spec.filesystem)) {
    const prefix =
      rule.kind === "deny"
        ? "DENIED"
        : rule.kind === "readonly"
          ? "READONLY"
          : "WRITABLE";
    const name = `${prefix}_${rule.index}`;
    defines.push({ name, value: rule.root });

    if (rule.kind === "deny") {
      lines.push(`(deny file-read* file-write* (subpath (param "${name}")))`);
    } else if (rule.kind === "readonly") {
      lines.push(`(deny file-write* (subpath (param "${name}")))`);
      lines.push(`(allow file-read* (subpath (param "${name}")))`);
    } else {
      lines.push(`(allow file-read* file-write* (subpath (param "${name}")))`);
    }
  }

  lines.push("(allow file-read-metadata)");

  if (spec.process.isolatePid) {
    lines.push("(deny signal)");
    lines.push("(allow signal (target same-sandbox))");
    lines.push("(deny process-info*)");
    lines.push("(allow process-info* (target same-sandbox))");
  }

  return { profile: `${lines.join("\n")}\n`, defines };
}

export function buildSeatbeltArgs(spec: SandboxSpec): string[] {
  const { profile, defines } = buildSeatbeltProfile(spec);
  const args = ["-p", profile];
  for (const { name, value } of defines) {
    args.push(`-D${name}=${value}`);
  }
  return args;
}
