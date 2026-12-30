#!/usr/bin/env node
import { readFileSync } from "node:fs";
import ts from "typescript";
import { addedRanges, changedFiles } from "./changed-files.js";

const equality = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isStringifyCall(node) {
  const call = ts.skipParentheses(node);
  return (
    ts.isCallExpression(call) &&
    ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === "JSON" &&
    call.expression.name.text === "stringify"
  );
}

const { base, files, untracked } = changedFiles();
const pending = new Map();

function inspect(file, ranges, checker) {
  const line = (pos) => file.getLineAndCharacterOfPosition(pos).line + 1;
  function changed(node, through = node) {
    const start = line(node.getStart(file));
    const end = line(through.end - 1);
    return ranges.some(([first, last]) => first <= end && last >= start);
  }
  function report(node, message) {
    console.error(`${file.fileName}:${line(node.getStart(file))}: ${message}`);
    process.exitCode = 1;
  }
  function checkUnion(node) {
    if (!changed(node)) return;
    if (!checker) {
      pending.set(file.fileName, ranges);
      return;
    }
    const type = checker.getTypeAtLocation(node.right);
    if (
      type.isUnion() &&
      type.types.every(
        (member) =>
          member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection),
      )
    ) {
      report(node, "Narrow typed unions with a discriminant instead of 'in'");
    }
  }
  function visit(node) {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword
    ) {
      checkUnion(node);
    } else if (!checker) {
      if (
        ts.isBinaryExpression(node) &&
        equality.has(node.operatorToken.kind) &&
        isStringifyCall(node.left) &&
        isStringifyCall(node.right) &&
        changed(node)
      ) {
        report(
          node,
          "Compare values directly instead of comparing JSON.stringify results",
        );
      }
      if (ts.isImportTypeNode(node) && node.qualifier && changed(node)) {
        report(node, "Use a top-level import type");
      }
      if (ts.isAsExpression(node)) {
        const inner = ts.skipParentheses(node.expression);
        if (
          ts.isAsExpression(inner) &&
          inner.type.kind === ts.SyntaxKind.UnknownKeyword &&
          changed(inner.type, node.type)
        ) {
          report(inner.type, "Avoid double assertions through unknown");
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

for (const file of files) {
  if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
  const ranges = untracked.has(file)
    ? [[1, Infinity]]
    : addedRanges(base, file);
  if (!ranges.length) continue;
  inspect(
    ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    ),
    ranges,
  );
}

if (pending.size) {
  const { config } = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(
    config.compilerOptions,
    process.cwd(),
  );
  const program = ts.createProgram([...pending.keys()], options);
  const checker = program.getTypeChecker();
  for (const [file, ranges] of pending)
    inspect(program.getSourceFile(file), ranges, checker);
}
