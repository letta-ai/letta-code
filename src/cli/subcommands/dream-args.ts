export const DREAM_HEADLESS_FLAGS = [
  "--new-agent",
  "--memfs",
  "--base-tools",
  "none",
  "--yolo",
] as const;

export interface ParsedDreamOptions {
  budget?: string;
  reasoningEffort?: string;
  rest: string[];
}

export function parseDreamOptions(options: string[]): ParsedDreamOptions {
  let budget: string | undefined;
  let reasoningEffort: string | undefined;
  const rest: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < options.length; i += 1) {
    const arg = options[i] as string;
    if (afterDoubleDash) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      rest.push(arg);
      continue;
    }
    if (arg === "--budget-usd") budget = options[++i] ?? "";
    else if (arg.startsWith("--budget-usd=")) budget = arg.slice(13);
    else if (arg === "--reasoning-effort") reasoningEffort = options[++i] ?? "";
    else if (arg.startsWith("--reasoning-effort="))
      reasoningEffort = arg.slice(19);
    else rest.push(arg);
  }
  return { budget, reasoningEffort, rest };
}
