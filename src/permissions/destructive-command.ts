import { homedir } from "node:os";
import { posix } from "node:path";
import { splitShellDenyCandidates } from "./shell-analysis";
import {
  executableName,
  innerScript,
  tokenizeShell,
  unwrapCommandWords,
} from "./shell-command-normalization";

function portablePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\/\/\?\/)?[a-z]:\//i, "/");
}

const home = portablePath(homedir());
const homePrefix =
  /^(?:~|\$(?:HOME|env:USERPROFILE|env:HOME)|\$\{(?:HOME|env:USERPROFILE)\}|%USERPROFILE%)(?=\/|$)/i;
const variable = /\$(?:\{[^}]+\}|[\w@*]+|\([^)]*\))|`[^`]*`/g;

function criticalTarget(
  target: string,
  cwd: string,
  recursive: boolean,
): boolean {
  const path = portablePath(target)
    .replace(homePrefix, () => home)
    .replace(/^\$(?:PWD|\{PWD\})(?=\/|$)/, () => cwd);
  const expanded = path.replace(variable, "");
  if (!expanded) return recursive && Boolean(path);
  if (
    path !== expanded &&
    /^\/[\w-][\w.-]*$/.test(expanded) &&
    !/^\/(?:bin|boot|dev|etc|home|lib|media|mnt|opt|proc|root|run|sbin|srv|sys|system|tmp|users|usr|var|volumes)$/i.test(
      expanded,
    )
  )
    return false;
  if (/^\/\/[^/]+\/[^/]+\/*(?:\*+)?$/.test(expanded)) return true;
  const absolute = posix.resolve("/", cwd, expanded);
  const base = absolute.replace(/\/(?:\.*\*+|\{\*,\.\*\}|\?+)$/, "") || "/";
  return (
    /^\/[^/]*$/.test(base) ||
    /^\/(?:home|users|mnt|media|volumes)\/[^/]+$/i.test(base) ||
    /^\/(?:mnt\/)?[a-z]\/users(?:\/[^/]+)?$/i.test(base) ||
    /^\/(?:media|run\/media)\/[^/]+\/[^/]+$/i.test(base) ||
    base === home ||
    base === cwd ||
    cwd.startsWith(`${base}/`)
  );
}

function diskHazard(name: string, args: string[]): string | undefined {
  if (
    /^mkfs/.test(name) ||
    name === "wipefs" ||
    (name === "diskutil" && /^erase(disk|volume)$/i.test(args[0] ?? "")) ||
    (name === "format" && args.some((arg) => /^[a-z]:/i.test(arg)))
  ) {
    return `disk or filesystem wipe (${name})`;
  }
  if (
    name === "dd" &&
    args.some((arg, index) => {
      const prefix = /^(?:of=|\d*>>?)/.exec(arg)?.[0];
      if (!prefix) return false;
      const destination = arg.slice(prefix.length) || args[index + 1] || "";
      const output = posix.normalize(destination);
      return (
        output.startsWith("/dev/") &&
        !/^\/dev\/(null|zero|stdout|stderr)$/.test(output)
      );
    })
  )
    return "dd write to a raw device";
  return undefined;
}

export function destructiveCommandHazard(
  command: string | string[],
  workingDirectory: string,
): string | undefined {
  const cwd = posix.resolve("/", portablePath(workingDirectory));
  const seen = new Set<string>();
  const pending = [command];
  while (pending.length) {
    const script = pending.pop();
    if (!script) continue;
    const segments =
      typeof script === "string" ? splitShellDenyCandidates(script) : [script];
    for (const segment of segments) {
      const words =
        typeof segment === "string"
          ? tokenizeShell(segment, true)
          : segment.filter((word) => typeof word === "string");
      const [program, ...args] = unwrapCommandWords(words);
      if (!program) continue;
      const name = executableName(program);
      const inner = innerScript(name, args);
      if (inner && !seen.has(inner)) {
        seen.add(inner);
        pending.push(inner);
      }
      const disk = diskHazard(name, args);
      if (disk) return disk;
      if (!/^(rm|rmdir|remove-item|ri|rd|del|erase)$/.test(name)) continue;
      const recursive = args.some((arg) =>
        /^(?:-[a-z]*r[a-z]*|--recursive|\/s)$/i.test(arg),
      );
      for (const arg of args) {
        if (
          arg.startsWith("-") ||
          (/^(rd|rmdir|del|erase)$/.test(name) && /^\/[sq]$/i.test(arg))
        )
          continue;
        if (criticalTarget(arg, cwd, recursive))
          return `${name} removal of a critical path (${arg})`;
      }
    }
  }
  return undefined;
}
