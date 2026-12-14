import { homedir } from "node:os";
import { posix } from "node:path";
import { splitShellDenyCandidates } from "./shell-analysis";
import { tokenizeShell } from "./shell-command-normalization";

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

function executable(word: string): string {
  return posix
    .basename(word.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.(exe|com)$/, "");
}

function unwrap(words: string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (
      /^(?:\w+=|(?:if|then|elif|else|while|until|do|!|time|\{)$)/.test(word)
    ) {
      index++;
      continue;
    }
    const name = executable(word);
    if (!/^(sudo|env|command|exec|nohup)$/.test(name)) break;
    index++;
    while (words[index]?.startsWith("-")) {
      const option = words[index++] ?? "";
      if (option === "--") break;
      if (
        (name === "sudo" &&
          /^(-[ugChpRTDrt]|--user|--group|--host|--chdir|--chroot)$/.test(
            option,
          )) ||
        (name === "env" && /^(-[uC]|--unset|--chdir)$/.test(option))
      )
        index++;
    }
  }
  return words.slice(index);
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

function innerScript(name: string, args: string[]): string | undefined {
  if (/^(bash|sh|zsh|dash|ksh)$/.test(name)) {
    const flag = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    if (flag >= 0) return args[flag + 1];
  }
  if (/^(pwsh|powershell|cmd)$/.test(name)) {
    const flag = args.findIndex((arg) => /^(?:-c(?:ommand)?|\/c)$/i.test(arg));
    if (flag >= 0) return args.slice(flag + 1).join(" ");
  }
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
      const [program, ...args] = unwrap(words);
      if (!program) continue;
      const name = executable(program);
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
