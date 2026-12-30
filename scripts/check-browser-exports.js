#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { walkRuntime } from "./check-sync-io.js";

export function checkBrowserExports(root = process.cwd()) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const entries = new Set();
  for (const entry of Object.values(manifest.exports)) {
    if (entry.browser) {
      entries.add(
        entry.browser.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts"),
      );
    }
  }
  const paths = new Map(
    [...entries].map((entry) => [resolve(root, entry), [entry]]),
  );
  walkRuntime(root, [...entries], {
    visitImport(from, name, target) {
      const path = paths.get(from);
      const file = target && relative(root, target).replaceAll("\\", "/");
      if (
        isBuiltin(name) ||
        /^(?:node:|bun:|bun$)/.test(name) ||
        /^(@earendil-works\/pi-ai|@letta-ai\/letta-client)(?:\/|$)/.test(
          name,
        ) ||
        (file && /^src\/(?:backend|providers)(?:\/|\.)/.test(file))
      ) {
        throw Error(
          `Browser export reaches a server dependency: ${[...path, file ?? name].join(" -> ")}`,
        );
      }
      if (target && !paths.has(target)) paths.set(target, [...path, file]);
    },
  });
  return paths.size;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(
    `Checked ${checkBrowserExports()} files reachable from browser exports`,
  );
}
