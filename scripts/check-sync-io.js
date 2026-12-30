#!/usr/bin/env node
import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const baselinePath = "scripts/sync-io-baseline.json";
const listenerEntries = [
  "src/cli/commands/listen.ts",
  "src/cli/subcommands/listen.tsx",
  "src/cli/subcommands/server.ts",
  "src/websocket/listen-client.ts",
  "src/websocket/app-server.ts",
];
const auditedRoots = [
  "src/{websocket/listener,tools,agent,cron,sandbox,lsp}/**/*",
  "src/backend/local/{local-backend,local-store,system-prompt-compilation}",
  "src/cli/helpers/{git-context,session-context}",
  "src/permissions/loader",
  "src/reminders/{engine,disk-space}",
  "src/utils/{disk-reserve,file-lock,fs,group-commit-journal,image-resize*,process-lease,rename-sync-with-retry,secrets-store}",
  "src/websocket/{listen-log,listen-register}",
];
const extensions = "{ts,tsx,js,jsx,mts,cts,cjs,mjs}";
const printer = ts.createPrinter({ removeComments: true });

function trackedModule(specifier) {
  if (!specifier || !ts.isStringLiteralLike(specifier)) return;
  const name = specifier.text.replace(/^node:/, "");
  if (name === "bun") return "Bun";
  return [
    "fs",
    "child_process",
    "module",
    "zlib",
    "cross-spawn",
    "execa",
  ].includes(name)
    ? name
    : undefined;
}

function moduleApis(specifier) {
  const module = trackedModule(specifier);
  return module ? [module] : [];
}

function importedApis(specifier, name, checker, seen) {
  const module = trackedModule(specifier);
  if (module) return [name === "default" ? module : `${module}.${name}`];
  const symbol = checker.getSymbolAtLocation(specifier);
  if (!symbol) return [];
  const exported = checker
    .getExportsOfModule(symbol)
    .find((item) => item.name === name);
  if (exported)
    return declarationApis(exported.declarations?.[0], checker, seen);
  if (name === "default") return [];
  const candidates = [];
  for (const decl of symbol.valueDeclaration?.statements ?? []) {
    if (
      ts.isExportDeclaration(decl) &&
      !decl.exportClause &&
      !decl.isTypeOnly &&
      !seen.has(decl)
    ) {
      const source = trackedModule(decl.moduleSpecifier);
      if (
        source &&
        isBuiltin(source) &&
        !Object.hasOwn(process.getBuiltinModule(source), name)
      )
        continue;
      candidates.push(
        ...importedApis(
          decl.moduleSpecifier,
          name,
          checker,
          new Set(seen).add(decl),
        ),
      );
    }
  }
  return candidates;
}

function declarationApis(decl, checker, seen) {
  if (!decl || seen.has(decl)) return [];
  seen.add(decl);
  if (ts.isImportSpecifier(decl)) {
    return importedApis(
      decl.parent.parent.parent.moduleSpecifier,
      (decl.propertyName ?? decl.name).text,
      checker,
      seen,
    );
  }
  if (ts.isExportSpecifier(decl)) {
    const source = decl.parent.parent.moduleSpecifier;
    if (source)
      return importedApis(
        source,
        (decl.propertyName ?? decl.name).text,
        checker,
        seen,
      );
    return declarationApis(
      checker.getExportSpecifierLocalTargetSymbol(decl)?.declarations?.[0],
      checker,
      seen,
    );
  }
  if (ts.isImportClause(decl))
    return importedApis(decl.parent.moduleSpecifier, "default", checker, seen);
  if (ts.isNamespaceImport(decl))
    return moduleApis(decl.parent.parent.moduleSpecifier);
  if (ts.isNamespaceExport(decl))
    return moduleApis(decl.parent.moduleSpecifier);
  if (ts.isImportEqualsDeclaration(decl))
    return moduleApis(decl.moduleReference.expression);
  if (ts.isVariableDeclaration(decl))
    return resolveApis(decl.initializer, checker, seen);
  if (ts.isExportAssignment(decl))
    return resolveApis(decl.expression, checker, seen);
  if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
    return memberApis(
      decl.parent.parent.initializer,
      (decl.propertyName ?? decl.name).text,
      checker,
      seen,
    );
  }
  return [];
}

function memberApis(node, member, checker, seen) {
  if (!node) return [];
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (decl && ts.isNamespaceImport(decl))
      return importedApis(
        decl.parent.parent.moduleSpecifier,
        member,
        checker,
        seen,
      );
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      if (seen.has(decl)) return [];
      seen.add(decl);
      return memberApis(decl.initializer, member, checker, seen);
    }
  }
  return resolveApis(node, checker, seen).map((owner) => `${owner}.${member}`);
}

function resolveApis(node, checker, seen = new Set()) {
  if (!node) return [];
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    const member = node.name ?? node.argumentExpression;
    if (!node.name && !ts.isStringLiteralLike(member)) return [];
    return memberApis(node.expression, member.text, checker, seen);
  } else if (ts.isCallExpression(node)) {
    const callees = resolveApis(node.expression, checker, seen);
    if (
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      callees.includes("require")
    )
      return moduleApis(node.arguments[0]);
    if (callees.includes("module.createRequire")) return ["require"];
    return callees
      .filter((api) => api.endsWith(".bind"))
      .map((api) => api.slice(0, -5));
  } else if (ts.isConditionalExpression(node)) {
    return [
      ...resolveApis(node.whenTrue, checker, new Set(seen)),
      ...resolveApis(node.whenFalse, checker, seen),
    ];
  } else if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAwaitExpression(node)
  ) {
    return resolveApis(node.expression, checker, seen);
  } else if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (
      ["Atomics", "Bun", "globalThis", "require"].includes(node.text) &&
      (!decl || decl.getSourceFile().isDeclarationFile)
    )
      return [node.text];
    return declarationApis(decl, checker, seen);
  }
  return [];
}

const syncMethods = new Map([
  ["fs", /^(?:\w+Sync|realpathSync\.native)$/],
  ["zlib", /^\w+Sync$/],
  ["Bun", /^(?:sleepSync|spawnSync)$/],
  ["child_process", /^(?:execSync|execFileSync|spawnSync)$/],
  ["cross-spawn", /^(?:spawn\.)?sync$/],
  [
    "execa",
    /^(?:(?:\$\.)?sync|commandSync|execa(?:Sync|CommandSync|NodeSync))$/,
  ],
  ["Atomics", /^wait$/],
]);

function syncApi(api) {
  const name = api
    .replace(/^globalThis\./, "")
    .replace(/^(cross-spawn|execa)\.default\./, "$1.")
    .replace(/\.(call|apply)$/, "");
  const dot = name.indexOf(".");
  if (syncMethods.get(name.slice(0, dot))?.test(name.slice(dot + 1)))
    return name;
}

export function findSyncCalls(file, checker) {
  const calls = [];
  const print = (node) => printer.printNode(ts.EmitHint.Expression, node, file);
  const targets = (node) =>
    [...new Set(resolveApis(node, checker).map(syncApi).filter(Boolean))]
      .sort()
      .join("|");
  function record(node, site) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    calls.push({ site, line: line + 1 });
  }
  function visit(node, owner) {
    if (ts.isFunctionLike(node)) {
      owner = (node.name ?? node.parent.name)?.getText(file) ?? owner;
    }
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const api = targets(node.expression ?? node.tag);
      if (api) {
        const args = (node.arguments ?? [node.template]).map(print).join(", ");
        record(node, `${owner} ${api}(${args.replace(/\s+/g, " ")})`);
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      for (const [index, arg] of (node.arguments ?? []).entries()) {
        const api = targets(arg);
        if (api) {
          const callee = print(node.expression).replace(/\s+/g, " ");
          record(arg, `${owner} ${api} as ${callee} argument ${index + 1}`);
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  }
  visit(file, "<module>");
  return calls;
}

function runtimeImports(file, checker) {
  const imports = new Set();
  const typeSpecifiersOnly = (bindings) =>
    bindings?.elements?.length > 0 &&
    bindings.elements.every((item) => item.isTypeOnly);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (
        clause?.isTypeOnly ||
        (!clause?.name && typeSpecifiersOnly(clause?.namedBindings))
      )
        return;
      specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly || typeSpecifiersOnly(node.exportClause)) return;
      specifier = node.moduleSpecifier;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      specifier = node.moduleReference.expression;
    } else if (
      ts.isCallExpression(node) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        resolveApis(node.expression, checker).includes("require"))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier))
      imports.add(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

export function walkRuntime(root, entries, { visitFile, visitImport }) {
  const code = /\.(?:[cm]?[jt]s|[jt]sx)$/;
  const config = ts.readConfigFile(
    join(root, "tsconfig.json"),
    ts.sys.readFile,
  );
  if (config.error)
    throw Error(
      ts.flattenDiagnosticMessageText(config.error.messageText, "\n"),
    );
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  if (parsed.errors.length)
    throw Error(
      ts.flattenDiagnosticMessageText(parsed.errors[0].messageText, "\n"),
    );
  const options = {
    ...parsed.options,
    noLib: true,
    lib: undefined,
    types: [],
    allowJs: true,
  };
  const cache = ts.createModuleResolutionCache(root, (file) => file, options);
  const host = ts.createCompilerHost(options, true);
  function localModule(name, path, required = false) {
    const target = ts.resolveModuleName(
      name,
      path,
      options,
      ts.sys,
      cache,
    ).resolvedModule;
    if (!target) {
      if (
        required &&
        /^(?:@\/|\.{1,2}\/)/.test(name) &&
        (!extname(name) || code.test(name))
      )
        throw Error(`Unresolved runtime import in ${path}: ${name}`);
      return;
    }
    const file = relative(root, target.resolvedFileName).replaceAll("\\", "/");
    if (
      isAbsolute(file) ||
      file.startsWith("../") ||
      file.split("/").includes("node_modules") ||
      !code.test(file) ||
      /\.d\.[cm]?ts$/.test(file)
    )
      return;
    return target;
  }
  host.resolveModuleNameLiterals = (literals, path) =>
    literals.map((literal) => ({
      resolvedModule: localModule(literal.text, path),
    }));
  const roots = new Set(entries.map((file) => resolve(root, file)));
  const files = new Set(roots);
  let program = ts.createProgram([...roots], options, host);
  for (const path of files) {
    if (!program.getSourceFile(path)) {
      for (const pending of files)
        if (!program.getSourceFile(pending)) roots.add(pending);
      program = ts.createProgram([...roots], options, host, program);
    }
    const file = program.getSourceFile(path);
    if (!file) throw Error(`Missing runtime entry: ${path}`);
    const checker = program.getTypeChecker();
    for (const name of runtimeImports(file, checker)) {
      const target = localModule(name, path, true);
      const resolved = target && resolve(target.resolvedFileName);
      visitImport?.(path, name, resolved);
      if (resolved) files.add(resolved);
    }
    visitFile?.(file, checker);
  }
  return files;
}

export function auditRuntime(root = process.cwd(), entries) {
  const production = (file) =>
    !/\.(?:test|test-helpers|spec|d)\.[^.]+$/.test(file);
  const seeds = entries ?? [
    ...listenerEntries,
    ...globSync(
      auditedRoots.map((dir) => `${dir}.${extensions}`),
      { cwd: root },
    ).filter(production),
  ];
  const actual = {};
  const files = walkRuntime(root, seeds, {
    visitFile(file, checker) {
      const calls = findSyncCalls(file, checker);
      if (calls.length)
        actual[relative(root, file.fileName).replaceAll("\\", "/")] = calls;
    },
  });
  return { files, actual };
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
  const { files, actual } = auditRuntime();
  if (process.argv.includes("--print-baseline")) {
    console.log(
      JSON.stringify(
        Object.fromEntries(
          Object.keys(actual)
            .sort()
            .map((file) => [
              file,
              actual[file].map((call) => call.site).sort(),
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
      console.log(`Checked ${files.size} runtime files for synchronous I/O`);
  }
}
