import catppuccinLatte from "@shikijs/themes/catppuccin-latte";
import catppuccinMocha from "@shikijs/themes/catppuccin-mocha";
import { createHighlighterCoreSync } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { colors } from "@/cli/components/colors";
import {
  CORE_GRAMMARS,
  configureSyntaxLanguages,
  ensureLanguageLoaded,
} from "@/cli/components/syntax-languages";

let shikiHighlighter: ReturnType<typeof createHighlighterCoreSync> | null =
  null;

function getShikiHighlighter(): ReturnType<typeof createHighlighterCoreSync> {
  if (shikiHighlighter === null) {
    shikiHighlighter = createHighlighterCoreSync({
      themes: [catppuccinMocha, catppuccinLatte],
      langs: CORE_GRAMMARS,
      engine: createJavaScriptRegexEngine(),
    });
    configureSyntaxLanguages({
      registerGrammar: (grammar) => shikiHighlighter?.loadLanguageSync(grammar),
    });
  }
  return shikiHighlighter;
}
const BASH_LANGUAGE = "bash";

export type StyledSpan = { text: string; color: string };

export type ClippedSpans = {
  spans: StyledSpan[];
  clipped: boolean;
};

export function clipStyledSpans(
  spans: StyledSpan[],
  maxColumns: number,
): ClippedSpans {
  if (maxColumns <= 0) {
    return { spans: [], clipped: spans.length > 0 };
  }

  let remaining = maxColumns;
  const clipped: StyledSpan[] = [];

  for (const span of spans) {
    if (remaining <= 0) {
      return { spans: clipped, clipped: true };
    }
    if (span.text.length <= remaining) {
      clipped.push(span);
      remaining -= span.text.length;
      continue;
    }

    clipped.push({ text: span.text.slice(0, remaining), color: span.color });
    return { spans: clipped, clipped: true };
  }

  return { spans: clipped, clipped: false };
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  rb: "ruby",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cs: "csharp",
  swift: "swift",
  kt: "kotlin",
  scala: "scala",
  php: "php",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  md: "markdown",
  mdx: "markdown",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  makefile: "makefile",
  dockerfile: "dockerfile",
  r: "r",
  lua: "lua",
  perl: "perl",
  pl: "perl",
  diff: "diff",
  graphql: "graphql",
  gql: "graphql",
  wasm: "wasm",
};

export function languageFromPath(filePath: string): string | undefined {
  const basename = filePath.split("/").pop() ?? filePath;
  const lower = basename.toLowerCase();
  if (lower === "makefile") return "makefile";
  if (lower === "dockerfile") return "dockerfile";
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx < 0) return undefined;
  const ext = basename.slice(dotIdx + 1).toLowerCase();
  return Object.hasOwn(EXT_TO_LANG, ext) ? EXT_TO_LANG[ext] : undefined;
}

const HEREDOC_RE = /<<-?\s*['"]?(\w+)['"]?\s*$/;
const REDIRECT_FILE_RE = />>?\s+(\S+)/;

export function highlightCommand(command: string): StyledSpan[][] {
  const allLines = command.split("\n");
  const firstLine = allLines[0] ?? "";
  const heredocMatch = HEREDOC_RE.exec(firstLine);

  if (heredocMatch && allLines.length > 2) {
    const marker = heredocMatch[1] ?? "EOF";
    let endIdx = allLines.length - 1;
    for (let i = allLines.length - 1; i > 0; i--) {
      if (allLines[i]?.trim() === marker) {
        endIdx = i;
        break;
      }
    }

    const bodyLines = allLines.slice(1, endIdx);
    const terminatorLine = allLines[endIdx] ?? marker;

    const bashSpans = highlightSingleLineBash(firstLine);

    const fileMatch = REDIRECT_FILE_RE.exec(
      firstLine.slice(0, heredocMatch.index),
    );
    const targetFile = fileMatch?.[1];
    const lang = targetFile ? languageFromPath(targetFile) : undefined;

    let bodySpanLines: StyledSpan[][];
    if (lang) {
      bodySpanLines =
        highlightCode(bodyLines.join("\n"), lang) ??
        bodyLines.map((l) => [{ text: l, color: colors.shellSyntax.text }]);
    } else {
      bodySpanLines = bodyLines.map((l) => [
        { text: l, color: colors.shellSyntax.text },
      ]);
    }

    const termSpans = highlightSingleLineBash(terminatorLine);

    return [bashSpans, ...bodySpanLines, termSpans];
  }

  return highlightFullBash(command);
}

function highlightSingleLineBash(line: string): StyledSpan[] {
  return (
    highlightCode(line, BASH_LANGUAGE)?.[0] ?? [
      { text: line, color: colors.shellSyntax.text },
    ]
  );
}

function highlightFullBash(command: string): StyledSpan[][] {
  return (
    highlightCode(command, BASH_LANGUAGE) ??
    command
      .split("\n")
      .map((line) => [{ text: line, color: colors.shellSyntax.text }])
  );
}

export function highlightCode(
  code: string,
  language: string,
): StyledSpan[][] | undefined {
  try {
    const highlighter = getShikiHighlighter();
    if (!ensureLanguageLoaded(language)) return undefined;
    const result = highlighter.codeToTokens(code, {
      lang: language,
      theme:
        colors.shellSyntax === colors.shellSyntaxLight
          ? "catppuccin-latte"
          : "catppuccin-mocha",
    });
    return result.tokens.map((line) =>
      line.map((token) => ({
        text: token.content,
        color: token.color ?? colors.shellSyntax.text,
      })),
    );
  } catch {
    return undefined;
  }
}
