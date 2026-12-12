import { parseArgs } from "node:util";
import { CLI_OPTIONS, preprocessCliArgs } from "@/cli/args";
import { getTerminalTelemetrySurface, telemetry } from "@/telemetry";
import { scrubTelemetryString } from "@/telemetry/redaction";

const RETAINED_FLAG_VALUES = new Set<string>([
  "agent",
  "backend",
  "input-format",
  "max-turns",
  "memfs-startup",
  "model",
  "output-format",
  "permission-mode",
  "reflection-step-count",
  "reflection-trigger",
  "sandbox",
  "toolset",
] satisfies (keyof typeof CLI_OPTIONS)[]);

export function formatStartupCommandForTelemetry(args: string[]): string {
  const { tokens } = parseArgs({
    args: preprocessCliArgs(args),
    options: CLI_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const parts: string[] = [];
  let skipRestOfArg = -1;
  for (const token of tokens) {
    if (token.kind !== "option" || token.index === skipRestOfArg) continue;
    if (token.name === "prompt" || !Object.hasOwn(CLI_OPTIONS, token.name)) {
      skipRestOfArg = token.index;
    }
    if (token.value === undefined || !RETAINED_FLAG_VALUES.has(token.name)) {
      parts.push(token.rawName);
    } else if (token.inlineValue) {
      parts.push(`${token.rawName}=${token.value}`);
    } else {
      parts.push(token.rawName, token.value);
    }
  }
  return scrubTelemetryString(parts.join(" "));
}

export function initTerminalTelemetry(isHeadless: boolean): void {
  telemetry.setSurface(getTerminalTelemetrySurface(isHeadless));
  telemetry.init({
    handleSigint: !isHeadless,
    startupCommand: formatStartupCommandForTelemetry(process.argv.slice(2)),
  });
}
