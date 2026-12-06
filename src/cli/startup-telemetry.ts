import { parseArgs } from "node:util";
import { CLI_OPTIONS, preprocessCliArgs } from "@/cli/args";
import { getTerminalTelemetrySurface, telemetry } from "@/telemetry";

const REDACTED_FLAG_VALUES = new Set<string>(["system-custom"]);

export function formatStartupCommandForTelemetry(args: string[]): string {
  const { tokens } = parseArgs({
    args: preprocessCliArgs(args),
    options: CLI_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const parts: string[] = [];
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (token.value === undefined || REDACTED_FLAG_VALUES.has(token.name)) {
      parts.push(token.rawName);
    } else if (token.inlineValue) {
      parts.push(`${token.rawName}=${token.value}`);
    } else {
      parts.push(token.rawName, token.value);
    }
  }
  return parts.join(" ");
}

export function initTerminalTelemetry(isHeadless: boolean): void {
  telemetry.setSurface(getTerminalTelemetrySurface(isHeadless));
  telemetry.init({
    handleSigint: !isHeadless,
    startupCommand: formatStartupCommandForTelemetry(process.argv.slice(2)),
  });
}
