#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";

const upstreamLintDirective = /^eslint-(?:disable|enable)\b/u;
const directive =
  /^(?:@ts-(?:check|nocheck|expect-error|ignore)\b|biome-ignore(?:-all|-start|-end)?\s|prettier-ignore\b|(?:istanbul|c8|v8) ignore\b|[#@]\s*source(?:Mapping)?URL=)/u;

function isDirective(comment, checkedJs, vendored) {
  const body = comment
    .slice(2, comment.startsWith("/*") ? -2 : undefined)
    .trim();
  return (
    directive.test(body) ||
    (vendored && upstreamLintDirective.test(body)) ||
    /^\/\/\/\s*<(?:reference|amd-module|amd-dependency)\s/u.test(comment) ||
    /^\/\*\*?\s*(?:@jsx(?:Frag|Runtime|ImportSource)?\s|[@#]__PURE__\s*\*\/)/u.test(
      comment,
    ) ||
    (checkedJs && /^\/\*\*\s*@type\s*\{/u.test(comment))
  );
}

function checkFile(file, source, checkJs) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    tree.languageVariant,
    source,
  );
  const checkedJs =
    /\.(?:[cm]?js|jsx)$/u.test(file) &&
    (tree.checkJsDirective?.enabled ?? checkJs);
  let header = true;

  function visit(node) {
    if (ts.isJSDoc(node)) return;
    if (!ts.isToken(node)) {
      for (const child of node.getChildren(tree)) visit(child);
      return;
    }
    const start = ts.isJsxText(node) ? node.pos : node.getStart(tree);
    scanner.setTextPos(node.pos);
    while (scanner.getTextPos() < start) {
      const kind = scanner.scan();
      if (
        kind !== ts.SyntaxKind.SingleLineCommentTrivia &&
        kind !== ts.SyntaxKind.MultiLineCommentTrivia
      )
        continue;
      const comment = scanner.getTokenText();
      if (isDirective(comment, checkedJs, file.startsWith("vendor/"))) continue;
      if (
        header &&
        /(?:\bcopyright\b|@license\b|SPDX-License-Identifier:)/iu.test(comment)
      )
        continue;
      if (
        header &&
        file.startsWith("vendor/") &&
        /^\/\/ Copied from https:\/\//u.test(comment)
      )
        continue;
      const { line } = tree.getLineAndCharacterOfPosition(
        scanner.getTokenPos(),
      );
      console.error(`${file}:${line + 1}: remove prose comment`);
      process.exitCode = 1;
    }
    header = false;
  }

  visit(tree);
}

const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
const paths = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8" },
).split("\0");
for (const file of paths) {
  if (
    !/\.(?:[cm]?[jt]sx?|jsonc)$/u.test(file) &&
    !/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/u.test(file)
  )
    continue;
  if (existsSync(file))
    checkFile(
      file,
      readFileSync(file, "utf8"),
      config.config?.compilerOptions?.checkJs,
    );
}
