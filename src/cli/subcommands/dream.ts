import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import dreamBudgetPrompt from "@/cli/subcommands/dream/dream-budget-prompt.md";
import dreamPrompt from "@/cli/subcommands/dream/dream-prompt.md";
import { WORKFLOW_ALLOWED_MODELS_ENV } from "@/tools/workflow/model-allowlist";

const DREAM_USAGE = `Usage: letta dream <trajectories-dir> [options]

Create a new agent and have it write its own memory from a directory of past
trajectories (for example, the output of \`letta trajectories export\`). The
agent decides how to work: alone, or with its own Workflow.
Other options are passed through to the headless run; choose the model and
reasoning effort with a catalog ID such as --model opus-5.5-1m-max.

  --budget-usd <n>     Optional spending limit in USD. The run stops at the
                       limit, and the prompt asks the agent to stay within it.
  --reasoning-effort <level>  Reasoning effort for the new agent, for models
                              whose catalog ID has no effort tier (for example
                              BYOK handles such as lc-openrouter/qwen/qwen4-max).
  --allowed-worker-models <ids>  Comma-separated models that Workflow workers
                                 may use. Defaults to the dreaming agent's own
                                 model; any other worker model is rejected.`;

function usageError(message: string): never {
  console.error(`${message}\n\n${DREAM_USAGE}`);
  process.exit(1);
}

export function expandDreamCommand(args: string[]): string[] {
  if (args[0] !== "dream") return args;
  const [dir, ...options] = args.slice(1);
  if (!dir || dir.startsWith("-")) {
    console.log(DREAM_USAGE);
    process.exit(dir === "-h" || dir === "--help" ? 0 : 1);
  }
  let budget: string | undefined;
  let allowedWorkerModels = "";
  const rest: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i] as string;
    if (arg === "--budget-usd") budget = options[++i] ?? "";
    else if (arg.startsWith("--budget-usd=")) budget = arg.slice(13);
    else if (arg === "--reasoning-effort")
      process.env.LETTA_DREAM_REASONING_EFFORT = options[++i] ?? "";
    else if (arg.startsWith("--reasoning-effort="))
      process.env.LETTA_DREAM_REASONING_EFFORT = arg.slice(19);
    else if (arg === "--allowed-worker-models")
      allowedWorkerModels = options[++i] ?? "";
    else if (arg.startsWith("--allowed-worker-models="))
      allowedWorkerModels = arg.slice(24);
    else rest.push(arg);
  }
  process.env[WORKFLOW_ALLOWED_MODELS_ENV] = allowedWorkerModels;
  let prompt = dreamPrompt;
  if (budget !== undefined) {
    const usd = Number(budget);
    if (!Number.isFinite(usd) || usd <= 0) {
      usageError("--budget-usd needs a positive number.");
    }
    const spendFile = join(tmpdir(), `letta-dream-spend-${process.pid}.json`);
    process.env.LETTA_RUN_MAX_COST_USD = String(usd);
    process.env.LETTA_RUN_SPEND_FILE = spendFile;
    prompt += `\n${dreamBudgetPrompt
      .replaceAll("{{budget}}", String(usd))
      .replaceAll("{{spendFile}}", spendFile)}`;
  }
  return [
    "-p",
    prompt.replaceAll("{{corpus}}", resolve(dir)),
    "--new-agent",
    "--memfs",
    "--base-tools",
    "none",
    "--yolo",
    ...rest,
  ];
}
