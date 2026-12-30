import { posix } from "node:path";
import {
  getOrderedSandboxPathRules,
  pathExpression,
  type SandboxSpec,
} from "./spec";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

interface SeatbeltDefine {
  name: string;
  value: string;
}

function collectMetadataLiteralRoots(
  filesystem: SandboxSpec["filesystem"],
): string[] {
  const deniedRoots = filesystem.deniedRoots;
  if (deniedRoots.length === 0) return [];

  const literals = new Set<string>(deniedRoots);
  const carvedRoots = [
    ...filesystem.baseWritableRoots,
    ...filesystem.readonlyRoots,
    ...filesystem.writableRoots,
  ];

  for (const carved of carvedRoots) {
    for (const denied of deniedRoots) {
      if (!carved.startsWith(`${denied}/`)) continue;
      let cursor = posix.dirname(carved);
      while (cursor !== denied && cursor.startsWith(`${denied}/`)) {
        literals.add(cursor);
        const parent = posix.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
  }

  return [...literals].sort();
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

  const metadataLiteralRoots = collectMetadataLiteralRoots(spec.filesystem);
  metadataLiteralRoots.forEach((root, i) => {
    const name = `META_${i}`;
    defines.push({ name, value: root });
    lines.push(`(allow file-read-metadata (literal (param "${name}")))`);
  });

  (spec.filesystem.noUnlinkLiterals ?? []).forEach((root, i) => {
    const name = `NO_UNLINK_${i}`;
    defines.push({ name, value: root });
    lines.push(`(deny file-write-unlink (literal (param "${name}")))`);
  });

  for (const exe of spec.deniedExecutables ?? []) {
    if (!/^[a-z0-9_][a-z0-9_.+-]*$/i.test(exe))
      throw new Error("Invalid executable name");
    const escaped = exe.replace(/[\\.+]/g, "\\$&");
    lines.push(`(deny process-exec* (regex #"/${escaped}$"))`);
  }
  const paths = new Set(
    spec.deniedExecutablePaths?.flatMap(({ path, target }) => [path, target]),
  );
  let index = 0;
  for (const value of paths) {
    const name = `DENY_EXEC_PATH_${index++}`;
    defines.push({ name, value });
    lines.push(
      `(deny process-exec* file-read* file-write* file-link file-clone (literal (param "${name}")))`,
    );
  }

  for (const pattern of spec.readonlyPathGlobs ?? []) {
    const regex = pathExpression(pattern, {
      absolute: posix.isAbsolute(pattern),
      ignoreCase: true,
    });
    lines.push(`(deny file-write* (regex #"${regex.replaceAll('"', '\\"')}"))`);
  }

  const denyFiles = "deny file-read* file-write* file-link file-clone";
  const ancestors = new Set(
    (spec.readonlyPathGlobs ?? []).map((pattern) => posix.dirname(pattern)),
  );
  for (const pattern of [
    ...(spec.blockedPaths ?? []),
    ...(spec.blockedPathGlobs ?? []),
  ]) {
    const absolute = posix.isAbsolute(pattern);
    const regex = pathExpression(pattern, { absolute, ignoreCase: true });
    lines.push(`(${denyFiles} (regex #"${regex.replaceAll('"', '\\"')}"))`);
    const wildcard = pattern.search(/[?*]/);
    const prefix = wildcard < 0 ? pattern : pattern.slice(0, wildcard + 1);
    for (
      let dir = posix.dirname(prefix);
      dir !== "/" && dir !== ".";
      dir = posix.dirname(dir)
    ) {
      ancestors.add(dir);
    }
  }
  for (const dir of ancestors) {
    const regex = pathExpression(dir, {
      absolute: posix.isAbsolute(dir),
      ignoreCase: true,
      exact: true,
    });
    lines.push(
      `(deny file-write-unlink (regex #"${regex.replaceAll('"', '\\"')}"))`,
    );
  }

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
