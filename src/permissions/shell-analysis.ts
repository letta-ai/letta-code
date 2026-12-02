export type ShellAnalysisNode =
  | {
      type: "command";
      segment: string;
    }
  | {
      type: "if";
      condition: string;
      thenBody: ShellAnalysisNode[];
    }
  | {
      type: "for";
      variableName: string;
      items: string[];
      body: ShellAnalysisNode[];
    };

function tryConsumeSafeRedirect(input: string, pos: number): number {
  const isAppend = input.startsWith(">>", pos);
  const opLen = isAppend ? 2 : 1;
  let cursor = pos + opLen;

  if (cursor < input.length && input[cursor] === "&") {
    cursor += 1;
    const fdStart = cursor;
    while (cursor < input.length && /[0-9]/.test(input[cursor] ?? "")) {
      cursor += 1;
    }
    return cursor > fdStart ? cursor - pos : 0;
  }

  while (
    cursor < input.length &&
    (input[cursor] === " " || input[cursor] === "\t")
  ) {
    cursor += 1;
  }

  if (cursor >= input.length) {
    return 0;
  }

  const targetStart = cursor;
  while (
    cursor < input.length &&
    !/[\s;|&><()`$'"]/.test(input[cursor] ?? "")
  ) {
    cursor += 1;
  }

  const target = input.slice(targetStart, cursor);
  return target === "/dev/null" ? cursor - pos : 0;
}

type SegmentPurpose = "read-only" | "scoped" | "heredoc-header" | "deny";

interface ShellHeredoc {
  delimiter: string;
  stripTabs: boolean;
  expand: boolean;
}

interface ShellSegmentFrame {
  start: number;
  segmentStart: number;
  end?: ")" | "`";
  quote: "'" | '"' | null;
  segment: string;
  redirectTarget: boolean;
  heredocs: ShellHeredoc[];
}

function newFrame(
  start: number,
  segmentStart: number,
  end?: ShellSegmentFrame["end"],
): ShellSegmentFrame {
  return {
    start,
    segmentStart,
    end,
    quote: null,
    segment: "",
    redirectTarget: false,
    heredocs: [],
  };
}

function scanShellSegments(
  input: string,
  purpose: SegmentPurpose,
  heredocBody = false,
): string[] | null {
  const segments: string[] = [];
  const parents: ShellSegmentFrame[] = [];
  const redirect = /(?:&>>?|<<<|<<-?|>>|<>|>\||[<>]&|[<>])[ \t]*/y;
  const heredocWord =
    /(?:[^\s;|&<>()"'\\]+|"(?:(?:\\.)|[^"\\])*"|'[^']*'|\\[^\n])+/y;
  const fd = /(?:^|\s)\d+$/;
  let frame = newFrame(0, 0);

  const append = (value: string) => {
    if (!frame.redirectTarget && !(heredocBody && !frame.end)) {
      frame.segment += value;
    }
  };
  const finish = (end: number) => {
    const segment = frame.segment.trim();
    if (segment) {
      segments.push(segment);
      const raw = input.slice(frame.segmentStart, end).trim();
      if (purpose === "deny" && raw !== segment) segments.push(raw);
    }
    frame.segment = "";
    frame.redirectTarget = false;
  };

  for (let i = 0; i < input.length; ) {
    const ch = input.charAt(i);
    const next = input.charAt(i + 1);
    if (ch === "\\" && frame.quote !== "'" && next) {
      if (next !== "\n") append(input.slice(i, i + 2));
      i += 2;
      continue;
    }

    if (!frame.quote && ch === frame.end) {
      finish(i);
      const start = frame.start;
      const parent = parents.pop();
      if (!parent) return null;
      frame = parent;
      append(input.slice(start, ++i));
      continue;
    }

    const literalBody = heredocBody && !frame.end;
    const processSubstitution =
      !literalBody &&
      !frame.quote &&
      (ch === "<" || ch === ">") &&
      next === "(";
    const commandSubstitution =
      frame.quote !== "'" && (ch === "`" || (ch === "$" && next === "("));
    const subshell =
      purpose === "deny" &&
      !literalBody &&
      !frame.quote &&
      ch === "(" &&
      (frame.end === ")" || !frame.segment.trim());
    if (processSubstitution || commandSubstitution || subshell) {
      if (purpose !== "deny") return null;
      parents.push(frame);
      const start = i;
      i += ch === "`" || ch === "(" ? 1 : 2;
      frame = newFrame(start, i, ch === "`" ? "`" : ")");
      continue;
    }

    if (literalBody) {
      i += 1;
      continue;
    }
    if (frame.quote) {
      append(ch);
      if (ch === frame.quote) frame.quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      frame.quote = ch;
      append(ch);
      i += 1;
      continue;
    }

    if (
      purpose === "deny" &&
      ch === "#" &&
      !frame.redirectTarget &&
      /(?:^|(?<!\\)(?:\\\\)*\s)$/.test(frame.segment)
    ) {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }

    redirect.lastIndex = i;
    const operator = redirect.exec(input)?.[0];
    if (operator) {
      if (purpose === "heredoc-header") {
        append(operator);
        i += operator.length;
        continue;
      }
      if (purpose === "deny") {
        if (ch !== "&") frame.segment = frame.segment.replace(fd, " ");
        frame.redirectTarget = true;
        i += operator.length;
        if (["<<", "<<-"].includes(operator.trimEnd())) {
          heredocWord.lastIndex = i;
          const word = heredocWord.exec(input)?.[0];
          if (word) {
            const delimiter = word.replace(
              /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
              (
                _match,
                single: string | undefined,
                double: string | undefined,
                escaped: string | undefined,
              ) =>
                single ??
                double?.replace(/\\([$"`\\])/g, "$1") ??
                escaped ??
                "",
            );
            frame.heredocs.push({
              delimiter,
              stripTabs: operator.startsWith("<<-"),
              expand: !/['"\\]/.test(word),
            });
            i += word.length;
            frame.redirectTarget = false;
          }
        }
        continue;
      }
      if (ch === "<" && !["<&", "<>"].includes(operator.trimEnd())) {
        append(operator);
        i += operator.length;
        continue;
      }
      const target = input
        .slice(i + operator.length)
        .match(/^[^\s;|&<>()]+/)?.[0];
      const duplicatesFd = /^[<>]&$/.test(operator.trimEnd());
      if (
        !target ||
        (duplicatesFd
          ? !/^\d+$/.test(target)
          : !/^(?:&?>>?)$/.test(operator.trimEnd()) || target !== "/dev/null")
      ) {
        return null;
      }
      if (ch !== "&") frame.segment = frame.segment.replace(fd, " ");
      append(" ");
      i += operator.length + target.length;
      continue;
    }

    if (";&|\n\r".includes(ch)) {
      const connector =
        ((ch === "&" || ch === "|") && ch === next) ||
        (ch === "|" && next === "&");
      if (purpose === "scoped" || purpose === "heredoc-header") {
        if ((ch === "&" && !connector) || (ch === "|" && next === "&"))
          return null;
      }
      if (purpose === "read-only" || purpose === "scoped") {
        if (connector && !input.slice(i + 2).trim()) return null;
      }
      finish(i);
      i += connector ? 2 : 1;
      if (ch === "\n" && frame.heredocs.length > 0) {
        for (const heredoc of frame.heredocs) {
          const bodyStart = i;
          let bodyEnd = i;
          while (i < input.length) {
            bodyEnd = i;
            const lineEnd = input.indexOf("\n", i);
            i = lineEnd < 0 ? input.length : lineEnd + 1;
            const line = input.slice(bodyEnd, lineEnd < 0 ? i : lineEnd);
            if (
              (heredoc.stripTabs ? line.replace(/^\t+/, "") : line) ===
              heredoc.delimiter
            ) {
              break;
            }
            bodyEnd = i;
          }
          if (heredoc.expand) {
            const commands = scanShellSegments(
              input.slice(bodyStart, bodyEnd),
              "deny",
              true,
            );
            if (commands) {
              for (const command of commands) segments.push(command);
            }
          }
        }
        frame.heredocs = [];
      }
      frame.segmentStart = i;
      continue;
    }

    if (frame.redirectTarget && /[ \t]/.test(ch)) {
      frame.redirectTarget = false;
      if (/\s$/.test(frame.segment)) {
        while (i < input.length && /[ \t]/.test(input.charAt(i))) i += 1;
        continue;
      }
    }
    append(ch);
    i += 1;
  }

  finish(input.length);
  while (parents.length > 0) {
    const parent = parents.pop();
    if (!parent) break;
    frame = parent;
    finish(input.length);
  }
  return segments;
}

export function splitShellSegments(
  input: string,
  sequential = false,
): string[] | null {
  return scanShellSegments(input, sequential ? "scoped" : "read-only");
}

export function splitShellHeredocHeader(input: string): string[] | null {
  return scanShellSegments(input, "heredoc-header");
}

export function splitShellDenyCandidates(input: string): string[] {
  return scanShellSegments(input, "deny") ?? [];
}

export function splitShellSegmentsAllowCommandSubstitution(
  input: string,
): string[] | null {
  const segments: string[] = [];
  let current = "";
  let i = 0;
  let quote: "single" | "double" | null = null;
  let commandSubstitutionDepth = 0;

  while (i < input.length) {
    const ch = input[i];

    if (!ch) {
      i += 1;
      continue;
    }

    if (quote === "single") {
      current += ch;
      if (ch === "'") {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (quote === "double") {
      if (ch === "\\" && i + 1 < input.length) {
        current += input.slice(i, i + 2);
        i += 2;
        continue;
      }

      if (ch === "$" && input.startsWith("$(", i)) {
        current += "$(";
        commandSubstitutionDepth += 1;
        i += 2;
        continue;
      }

      current += ch;
      if (commandSubstitutionDepth > 0 && ch === ")") {
        commandSubstitutionDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (commandSubstitutionDepth > 0) {
      if (ch === "\\" && i + 1 < input.length) {
        current += input.slice(i, i + 2);
        i += 2;
        continue;
      }

      if (ch === "$" && input.startsWith("$(", i)) {
        current += "$(";
        commandSubstitutionDepth += 1;
        i += 2;
        continue;
      }

      current += ch;
      if (ch === '"') {
        quote = "double";
        i += 1;
        continue;
      }
      if (ch === "'") {
        quote = "single";
        i += 1;
        continue;
      }
      if (ch === ")") {
        commandSubstitutionDepth -= 1;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      quote = "single";
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      quote = "double";
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      current += input.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (input.startsWith(">>", i) || ch === ">") {
      const skipLen = tryConsumeSafeRedirect(input, i);
      if (skipLen > 0) {
        i += skipLen;
        continue;
      }
      return null;
    }

    if (ch === "$" && input.startsWith("$(", i)) {
      current += "$(";
      commandSubstitutionDepth += 1;
      i += 2;
      continue;
    }

    if (ch === "`") {
      return null;
    }

    if (input.startsWith("&&", i)) {
      if (i + 2 >= input.length || input.slice(i + 2).trim() === "") {
        return null;
      }
      segments.push(current);
      current = "";
      i += 2;
      continue;
    }

    if (input.startsWith("||", i)) {
      if (i + 2 >= input.length || input.slice(i + 2).trim() === "") {
        return null;
      }
      segments.push(current);
      current = "";
      i += 2;
      continue;
    }

    if (ch === ";") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }

    if (ch === "|") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

export function isShellExecutor(command: string): boolean {
  return command === "bash" || command === "sh";
}

export function stripShellQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function tokenizeShellWords(segment: string): string[] {
  const matches = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) {
    return [];
  }
  return matches.map((token) => stripShellQuotes(token));
}

export function extractDashCArgument(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    if (token === "-c" || token === "-lc" || /^-[a-zA-Z]*c$/.test(token)) {
      return tokens[i + 1];
    }
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function substituteShellVariable(
  segment: string,
  variableName: string,
  value: string,
): string {
  const escapedName = escapeRegExp(variableName);
  return segment
    .replace(new RegExp(`\\$\\{${escapedName}\\}`, "g"), value)
    .replace(new RegExp(`\\$${escapedName}(?![A-Za-z0-9_])`, "g"), value);
}

function isReservedShellControlSegment(segment: string): boolean {
  return (
    segment === "fi" ||
    segment === "done" ||
    segment === "then" ||
    segment === "do" ||
    segment.startsWith("then ") ||
    segment.startsWith("do ") ||
    segment === "else" ||
    segment.startsWith("else ")
  );
}

function parseIfNode(
  segments: string[],
  startIndex: number,
): { node: ShellAnalysisNode; nextIndex: number } | null {
  const firstSegment = segments[startIndex]?.trim() ?? "";
  if (!firstSegment.startsWith("if ")) {
    return null;
  }

  const condition = firstSegment.slice(3).trim();
  if (!condition) {
    return null;
  }

  const bodySegments: string[] = [];
  let sawThen = false;

  for (let index = startIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index]?.trim() ?? "";
    if (!segment) {
      continue;
    }

    if (segment === "fi") {
      if (!sawThen || bodySegments.length === 0) {
        return null;
      }
      const thenBody = parseShellAnalysisSegments(bodySegments);
      if (!thenBody) {
        return null;
      }
      return {
        node: {
          type: "if",
          condition,
          thenBody,
        },
        nextIndex: index + 1,
      };
    }

    if (!sawThen) {
      if (segment === "then") {
        sawThen = true;
        continue;
      }

      if (segment.startsWith("then ")) {
        sawThen = true;
        const inlineBody = segment.slice(5).trim();
        if (inlineBody) {
          bodySegments.push(inlineBody);
        }
        continue;
      }

      return null;
    }

    if (segment === "else" || segment.startsWith("else ")) {
      return null;
    }

    bodySegments.push(segment);
  }

  return null;
}

function parseForNode(
  segments: string[],
  startIndex: number,
): { node: ShellAnalysisNode; nextIndex: number } | null {
  const firstSegment = segments[startIndex]?.trim() ?? "";
  const tokens = tokenizeShellWords(firstSegment);
  const variableName = tokens[1];

  if (
    tokens[0] !== "for" ||
    !variableName ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variableName) ||
    tokens[2] !== "in"
  ) {
    return null;
  }

  const items = tokens.slice(3);
  if (items.length === 0) {
    return null;
  }

  const bodySegments: string[] = [];
  let sawDo = false;

  for (let index = startIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index]?.trim() ?? "";
    if (!segment) {
      continue;
    }

    if (segment === "done") {
      if (!sawDo || bodySegments.length === 0) {
        return null;
      }
      const body = parseShellAnalysisSegments(bodySegments);
      if (!body) {
        return null;
      }
      return {
        node: {
          type: "for",
          variableName,
          items,
          body,
        },
        nextIndex: index + 1,
      };
    }

    if (!sawDo) {
      if (segment === "do") {
        sawDo = true;
        continue;
      }

      if (segment.startsWith("do ")) {
        sawDo = true;
        const inlineBody = segment.slice(3).trim();
        if (inlineBody) {
          bodySegments.push(inlineBody);
        }
        continue;
      }

      return null;
    }

    bodySegments.push(segment);
  }

  return null;
}

export function parseShellAnalysisSegments(
  segments: string[],
): ShellAnalysisNode[] | null {
  const nodes: ShellAnalysisNode[] = [];

  for (let index = 0; index < segments.length; ) {
    const segment = segments[index]?.trim() ?? "";
    if (!segment) {
      index += 1;
      continue;
    }

    if (segment.startsWith("if ")) {
      const parsed = parseIfNode(segments, index);
      if (!parsed) {
        return null;
      }
      nodes.push(parsed.node);
      index = parsed.nextIndex;
      continue;
    }

    if (segment.startsWith("for ")) {
      const parsed = parseForNode(segments, index);
      if (!parsed) {
        return null;
      }
      nodes.push(parsed.node);
      index = parsed.nextIndex;
      continue;
    }

    if (isReservedShellControlSegment(segment)) {
      return null;
    }

    nodes.push({
      type: "command",
      segment,
    });
    index += 1;
  }

  return nodes;
}

export function parseShellAnalysis(
  command: string,
): ShellAnalysisNode[] | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }

  const segments = splitShellSegments(trimmed);
  if (!segments || segments.length === 0) {
    return null;
  }

  return parseShellAnalysisSegments(segments);
}
