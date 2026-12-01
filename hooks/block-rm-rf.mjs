import { readFileSync } from "node:fs";
import { basename } from "node:path/posix";
import { LangVariant, parse, walk } from "sh-syntax";

function literal(parts) {
  let text = "";
  for (const part of parts) {
    if (part.type === "DblQuoted") {
      const value = literal(part.parts);
      if (value === null) return null;
      text += value;
    } else if (part.type === "Lit" || part.type === "SglQuoted") {
      text += part.value;
    } else {
      return null;
    }
  }
  return text;
}

function recursiveForce(args) {
  const words = args.map((word) => literal(word.parts));
  let index = 0;
  while (index < words.length) {
    const executable = basename(words[index++] ?? "");
    if (executable === "rm") break;
    if (!["env", "sudo", "command", "exec"].includes(executable)) return false;
    if (executable === "env" && words[index] === "-i") index++;
    if (executable === "sudo" && words[index] === "-u") index += 2;
    if (words[index] === "--") index++;
    if (executable === "env" || executable === "sudo") {
      while (/^[a-zA-Z_][a-zA-Z_0-9]*=/.test(words[index])) index++;
    }
  }
  let recursive = false;
  let force = false;
  for (const word of words.slice(index)) {
    if (word === "--") break;
    const flags = /^-[a-zA-Z]+$/.test(word) ? word : "";
    recursive ||= word === "--recursive" || /[rR]/.test(flags);
    force ||= word === "--force" || flags.includes("f");
  }
  return recursive && force;
}

const tree = await parse(readFileSync(0, "utf8"), { variant: LangVariant.LangBash });
walk(tree, (node) => {
  if (node.type === "CallExpr" && recursiveForce(node.args)) {
    console.error("Blocked: rm -rf commands must be ran manually, use rm and rmdir instead.");
    process.exit(2);
  }
});
