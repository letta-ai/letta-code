#!/usr/bin/env node
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const baselinePath = "scripts/sync-io-baseline.json";
const roots = [
  "src/{websocket/listener,tools,agent,cron,sandbox,lsp}/**/*",
  "src/backend/local/{local-backend,local-store,system-prompt-compilation}",
  "src/cli/helpers/{git-context,session-context}",
  "src/cli/subcommands/listen",
  "src/permissions/loader",
  "src/reminders/{engine,disk-space}",
  "src/utils/{disk-reserve,file-lock,fs,group-commit-journal,image-resize*,process-lease,rename-sync-with-retry,secrets-store}",
  "src/websocket/{listen-log,listen-register}",
];
const printer = ts.createPrinter({ removeComments: true });

function builtin(specifier) {
  if (!specifier || !ts.isStringLiteralLike(specifier)) return;
  const name = specifier.text.replace(/^node:/, "");
  if (name === "bun") return "Bun";
  return ["fs", "child_process", "module"].includes(name) ? name : undefined;
}

function resolveCall(node, checker, seen = new Set()) {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    const owner = resolveCall(node.expression, checker, seen);
    const member = node.name ?? node.argumentExpression;
    if (owner && (node.name || ts.isStringLiteralLike(member))) {
      return `${owner}.${member.text}`;
    }
  } else if (ts.isCallExpression(node)) {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
      return builtin(node.arguments[0]);
    const callee = resolveCall(node.expression, checker, seen);
    if (callee === "require") return builtin(node.arguments[0]);
    if (callee === "module.createRequire") return "require";
    if (callee?.endsWith(".bind")) return callee.slice(0, -5);
  } else if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAwaitExpression(node)
  ) {
    return resolveCall(node.expression, checker, seen);
  } else if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (!decl)
      return ["Atomics", "Bun", "globalThis", "require"].includes(node.text)
        ? node.text
        : undefined;
    if (ts.isImportSpecifier(decl)) {
      const source = builtin(decl.parent.parent.parent.moduleSpecifier);
      const name = (decl.propertyName ?? decl.name).text;
      return name === "default" ? source : `${source}.${name}`;
    }
    if (ts.isNamespaceImport(decl))
      return builtin(decl.parent.parent.moduleSpecifier);
    if (ts.isImportClause(decl)) return builtin(decl.parent.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(decl))
      return builtin(decl.moduleReference.expression);
    if (ts.isVariableDeclaration(decl))
      return resolveCall(decl.initializer, checker, seen);
    if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
      const owner = resolveCall(decl.parent.parent.initializer, checker, seen);
      return `${owner}.${(decl.propertyName ?? decl.name).text}`;
    }
  }
}

export function findSyncCalls(file, checker) {
  const calls = [];
  function visit(node, owner) {
    if (ts.isFunctionLike(node)) {
      owner = (node.name ?? node.parent.name)?.getText(file) ?? owner;
    }
    if (ts.isCallExpression(node)) {
      const api = resolveCall(node.expression, checker)
        ?.replace(/^globalThis\./, "")
        ?.replace(/\.(call|apply)$/, "");
      if (
        api &&
        /^(fs\.\w+Sync|fs\.realpathSync\.native|Bun\.spawnSync|child_process\.(execSync|execFileSync|spawnSync)|Atomics\.wait)$/.test(
          api,
        )
      ) {
        const args = node.arguments
          .map((arg) => printer.printNode(ts.EmitHint.Expression, arg, file))
          .join(", ");
        const { line } = file.getLineAndCharacterOfPosition(
          node.getStart(file),
        );
        calls.push({
          site: `${owner} ${api}(${args.replace(/\s+/g, " ")})`,
          line: line + 1,
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  }
  visit(file, "<module>");
  return calls;
}

export function compareSites(expected, actual) {
  const failures = [];
  for (const file of new Set([
    ...Object.keys(expected),
    ...Object.keys(actual),
  ])) {
    const remaining = [...(expected[file] ?? [])];
    for (const { site, line } of actual[file] ?? []) {
      const index = remaining.indexOf(site);
      if (index === -1) failures.push(`${file}:${line} new sync I/O: ${site}`);
      else remaining.splice(index, 1);
    }
    for (const site of remaining)
      failures.push(`${file}: remove obsolete allowance: ${site}`);
  }
  return failures;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const files = globSync(
    roots.map((root) => `${root}.{ts,tsx,js,jsx,mts,cts,cjs,mjs}`),
  )
    .filter((file) => !/\.(test|test-helpers|spec|d)\.[^.]+$/.test(file))
    .sort();
  const program = ts.createProgram(files, {
    noResolve: true,
    noLib: true,
    types: [],
    allowJs: true,
  });
  const checker = program.getTypeChecker();
  const actual = {};
  for (const file of files) {
    const calls = findSyncCalls(program.getSourceFile(file), checker);
    if (calls.length) actual[file.replaceAll("\\", "/")] = calls;
  }
  if (process.argv.includes("--print-baseline")) {
    console.log(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(actual).map(([file, calls]) => [
            file,
            calls.map((call) => call.site).sort(),
          ]),
        ),
        null,
        2,
      ),
    );
  } else {
    const failures = compareSites(
      JSON.parse(readFileSync(baselinePath, "utf8")),
      actual,
    );
    if (failures.length) {
      console.error(failures.join("\n"));
      process.exitCode = 1;
    } else
      console.log(`Checked ${files.length} runtime files for synchronous I/O`);
  }
}
