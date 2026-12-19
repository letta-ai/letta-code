export const DREAM_HEADLESS_FLAGS = [
  "--new-agent",
  "--memfs",
  "--base-tools",
  "none",
  "--yolo",
] as const;

export interface ParsedDreamOptions {
  budget?: string;
  promptFile?: string;
  reasoningEffort?: string;
  allowedWorkerModels: string;
  lockWorkerEffort: boolean;
  workerTools?: string;
  rest: string[];
}

export function parseDreamOptions(
  options: string[],
): ParsedDreamOptions | { error: string } {
  let budget: string | undefined;
  let promptFile: string | undefined;
  let reasoningEffort: string | undefined;
  let allowedWorkerModels = "";
  let lockWorkerEffort = false;
  let workerTools: string | undefined;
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
    else if (arg === "--prompt-file") {
      const path = options[i + 1];
      promptFile = "";
      if (path !== undefined && !path.startsWith("-")) {
        promptFile = path;
        i += 1;
      }
    } else if (arg.startsWith("--prompt-file=")) {
      promptFile = arg.slice("--prompt-file=".length);
    } else if (arg === "--reasoning-effort")
      reasoningEffort = options[++i] ?? "";
    else if (arg.startsWith("--reasoning-effort="))
      reasoningEffort = arg.slice(19);
    else if (arg === "--allowed-worker-models")
      allowedWorkerModels = options[++i] ?? "";
    else if (arg.startsWith("--allowed-worker-models="))
      allowedWorkerModels = arg.slice(24);
    else if (
      arg === "--lock-worker-effort" ||
      arg.startsWith("--lock-worker-effort=")
    ) {
      const next = options[i + 1];
      if (
        arg !== "--lock-worker-effort" ||
        (next !== undefined && !next.startsWith("-"))
      ) {
        return { error: "--lock-worker-effort does not take a value." };
      }
      lockWorkerEffort = true;
    } else if (arg === "--worker-tools") {
      const tools = options[i + 1];
      workerTools = "";
      if (tools !== undefined && !tools.startsWith("-")) {
        workerTools = tools;
        i += 1;
      }
    } else if (arg.startsWith("--worker-tools=")) {
      workerTools = arg.slice("--worker-tools=".length);
    } else rest.push(arg);
  }
  return {
    budget,
    promptFile,
    reasoningEffort,
    allowedWorkerModels,
    lockWorkerEffort,
    workerTools,
    rest,
  };
}
