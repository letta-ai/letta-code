import {
  splitShellDenyCandidates,
  splitShellSegmentsAllowCommandSubstitution,
  tokenizeShellWords,
} from "./shell-analysis";

const SHELL_EXECUTORS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function trimMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2) {
    return trimmed;
  }

  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && last === first) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

export function normalizeExecutableToken(token: string): string {
  const normalized = trimMatchingQuotes(token).replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  const executable = parts[parts.length - 1] ?? normalized;
  return executable.toLowerCase();
}

export function tokenizeShell(
  input: string,
  preserveWindowsPaths = false,
): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "single" | "double" | null = null;
  let escaping = false;
  let quoted = false;

  const flush = () => {
    if (current.length > 0 || quoted) {
      quoted = false;
      tokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) {
      continue;
    }

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (ch === "\\" && quote !== "single") {
      if (
        preserveWindowsPaths &&
        ((quote === "double" && input[i + 1] !== '"') ||
          /^(?:[a-z]:|\\|\$env:|%|\.{1,2}\\)/i.test(current + ch))
      ) {
        current += ch;
        continue;
      }
      escaping = true;
      continue;
    }

    if (quote === "single") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === "double") {
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      quoted = true;
      quote = "single";
      continue;
    }

    if (ch === '"') {
      quoted = true;
      quote = "double";
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      continue;
    }

    current += ch;
  }

  if (escaping) {
    current += "\\";
  }
  flush();

  return tokens;
}

function extractCommandAfterEnvPrefixes(segment: string): string | null {
  const trimmed = segment.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed === "cd" || trimmed.startsWith("cd ")) {
    return null;
  }

  if (trimmed === "export" || trimmed.startsWith("export ")) {
    return null;
  }

  const tokens = tokenizeShellWords(trimmed);
  if (tokens.length === 0) {
    return null;
  }

  let index = 0;

  if (normalizeExecutableToken(tokens[0] ?? "") === "env") {
    index += 1;
    while (index < tokens.length) {
      const token = tokens[index] ?? "";
      if (!token) {
        index += 1;
        continue;
      }

      if (/^-[A-Za-z]+$/.test(token) || ENV_ASSIGNMENT_PATTERN.test(token)) {
        index += 1;
        continue;
      }

      break;
    }
  }

  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (!token || !ENV_ASSIGNMENT_PATTERN.test(token)) {
      break;
    }
    index += 1;
  }

  if (index >= tokens.length) {
    return null;
  }

  if (index === 0) {
    return trimmed;
  }

  return tokens.slice(index).join(" ").trim() || null;
}

function isDashCFlag(token: string): boolean {
  return token === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token);
}

function extractInnerShellCommand(tokens: string[]): string | null {
  if (tokens.length === 0) {
    return null;
  }

  let index = 0;

  if (normalizeExecutableToken(tokens[0] ?? "") === "env") {
    index += 1;
    while (index < tokens.length) {
      const token = tokens[index] ?? "";
      if (!token) {
        index += 1;
        continue;
      }

      if (/^-[A-Za-z]+$/.test(token)) {
        index += 1;
        continue;
      }

      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        index += 1;
        continue;
      }

      break;
    }
  }

  const executableToken = tokens[index];
  if (!executableToken) {
    return null;
  }
  if (!SHELL_EXECUTORS.has(normalizeExecutableToken(executableToken))) {
    return null;
  }

  for (let i = index + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    if (!isDashCFlag(token)) {
      continue;
    }

    const innerCommand = tokens[i + 1];
    if (!innerCommand) {
      return null;
    }

    return trimMatchingQuotes(innerCommand);
  }

  return null;
}

export function unwrapShellLauncherSegment(segment: string): string {
  const tokens = tokenizeShell(segment);
  let index = 0;
  while (ENV_ASSIGNMENT_PATTERN.test(tokens[index] ?? "")) index++;
  return extractInnerShellCommand(tokens.slice(index))?.trim() ?? segment;
}

export function unwrapShellLauncherCommand(command: string): string {
  let current = command.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current) {
      break;
    }
    const tokens = tokenizeShell(current);
    const inner = extractInnerShellCommand(tokens);
    if (!inner || inner === current) {
      break;
    }
    current = inner.trim();
  }
  return current;
}

export function extractPrimaryShellCommand(command: string): string {
  const unwrapped = unwrapShellLauncherCommand(command);
  const segments = splitShellSegmentsAllowCommandSubstitution(unwrapped) ?? [
    unwrapped,
  ];

  for (const segment of segments) {
    const primary = extractCommandAfterEnvPrefixes(segment);
    if (primary) {
      return primary;
    }
  }

  return unwrapped.trim();
}

export const gitOptionsWithValue = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
];

export function extractShellDenyCandidates(command: string): string[] {
  const candidates = new Set<string>();
  const addWords = (words: string[]) => {
    const argv = unwrapCommandWords(words);
    for (const tokens of [words, argv]) {
      const [executable, ...args] = tokens;
      if (!executable) continue;
      const name = executableName(executable);
      candidates.add(tokens.join(" "));
      candidates.add([name, ...args].join(" "));
      if (name === "git") {
        let index = 0;
        while (args[index]?.startsWith("-")) {
          const flag = args[index++] ?? "";
          if (flag === "--") break;
          if (gitOptionsWithValue.includes(flag)) index++;
        }
        if (index) candidates.add([name, ...args.slice(index)].join(" "));
      }
    }
    return argv[0] && innerScript(executableName(argv[0]), argv.slice(1));
  };
  const addScript = (script: string, depth: number) => {
    for (const segment of splitShellDenyCandidates(script)) {
      const command = segment.replace(
        /^(?:(?:if|then|elif|else|while|until|do|!|time|\{)[ \t]+)+/,
        "",
      );
      const normalized = extractCommandAfterEnvPrefixes(command) ?? command;
      candidates.add(segment);
      if (command) candidates.add(command);
      if (normalized) candidates.add(normalized);
      const unwrapped = unwrapShellLauncherCommand(normalized);
      const nested = new Set([addWords(tokenizeShell(command, true))]);
      if (command.includes("\\"))
        nested.add(addWords(tokenizeShell(command, false)));
      if (depth >= 5) continue;
      if (unwrapped !== normalized) nested.add(unwrapped);
      for (const child of nested) {
        if (child && child !== command) addScript(child, depth + 1);
      }
    }
  };
  addScript(command, 0);
  return [...candidates];
}

export function normalizeBashRulePayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    return "";
  }

  const hasWildcardSuffix = trimmed.endsWith(":*");
  const withoutWildcard = hasWildcardSuffix
    ? trimmed.slice(0, -2).trimEnd()
    : trimmed;
  const unwrapped = unwrapShellLauncherCommand(withoutWildcard);
  const normalized = normalizeGitCommandPrefix(unwrapped);

  if (hasWildcardSuffix) {
    return `${normalized}:*`;
  }
  return normalized;
}

function normalizeGitCommandPrefix(command: string): string {
  const trimmed = command.trim();
  if (!trimmed.startsWith("git ")) {
    return trimmed;
  }

  const tokens = tokenizeShell(trimmed);
  if (tokens[0] !== "git") {
    return trimmed;
  }

  const normalizedTokens = ["git"];
  let index = 1;

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) {
      index += 1;
      continue;
    }

    if (token === "-C") {
      index += 2;
      continue;
    }

    normalizedTokens.push(...tokens.slice(index));
    return normalizedTokens.join(" ");
  }

  return normalizedTokens.join(" ");
}

export function executableName(word: string): string {
  return normalizeExecutableToken(word).replace(/\.(exe|com)$/, "");
}

export function innerScript(name: string, args: string[]): string | undefined {
  if (name === "eval") {
    const rest = args[0] === "--" ? args.slice(1) : args;
    return rest.length ? rest.join(" ") : undefined;
  }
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

export function unwrapCommandWords(words: string[]): string[] {
  let current = words;
  let index = 0;
  let splitDepth = 0;
  while (index < current.length) {
    const word = current[index] ?? "";
    if (
      /^(?:\w+=|(?:if|then|elif|else|while|until|do|!|time|\{)$)/.test(word)
    ) {
      index++;
      continue;
    }
    const name = executableName(word);
    if (!/^(sudo|env|command|exec|nohup|nice|timeout)$/.test(name)) break;
    index++;
    let splitArg: string | undefined;
    while (current[index]?.startsWith("-")) {
      const option = current[index++] ?? "";
      if (option === "--") break;
      if (name === "env") {
        if (option === "--split-string" || /^-[a-zA-Z]*S$/.test(option)) {
          splitArg = current[index++];
          break;
        }
        if (option.startsWith("--split-string=")) {
          splitArg = option.slice("--split-string=".length);
          break;
        }
        const shortSplit = /^-[a-zA-Z]*S(.+)$/.exec(option);
        if (shortSplit) {
          splitArg = shortSplit[1];
          break;
        }
      }
      if (
        (name === "sudo" &&
          /^(-[ugChpRTDrt]|--user|--group|--host|--chdir|--chroot)$/.test(
            option,
          )) ||
        (name === "env" &&
          /^(-[uCPa]|--unset|--chdir|--argv0)$/.test(option)) ||
        (name === "exec" && /^-[cl]*a$/.test(option)) ||
        (name === "nice" && /^(-n|--adjustment)$/.test(option)) ||
        (name === "timeout" && /^(-[ks]|--kill-after|--signal)$/.test(option))
      )
        index++;
    }
    if (splitArg !== undefined && splitDepth < 16) {
      current = [...tokenizeShell(splitArg, true), ...current.slice(index)];
      index = 0;
      splitDepth++;
      continue;
    }
    if (name === "timeout" && index < current.length) {
      index++;
    }
  }
  return current.slice(index);
}
