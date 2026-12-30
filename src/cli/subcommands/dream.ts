import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import dreamBudgetPrompt from "@/cli/subcommands/dream/dream-budget-prompt.md";
import dreamPrompt from "@/cli/subcommands/dream/dream-prompt.md";
import {
  DREAM_HEADLESS_FLAGS,
  parseDreamOptions,
} from "@/cli/subcommands/dream-args";
import { WORKFLOW_ALLOWED_MODELS_ENV } from "@/tools/workflow/model-allowlist";
import { WORKFLOW_LOCK_WORKER_EFFORT_ENV } from "@/tools/workflow/worker-effort";
import { WORKFLOW_DEFAULT_TOOLS_ENV } from "@/tools/workflow/worker-tools";

const DREAM_USAGE = `Usage: letta dream [trajectories-dir] [options]

Create a new agent and have it write its own memory from a directory of past
trajectories (for example, the output of \`letta trajectories export\`). The
agent decides how to work: alone, or with its own Workflow.
Other options are passed through to the headless run; choose the model and
reasoning effort with a catalog ID such as --model opus-5.5-1m-max.

  --prompt-file <path>  Read the prompt from a file. A trajectories directory
                        is required for the default prompt or if the file
                        contains {{corpus}}.
  --budget-usd <n>     Optional spending limit in USD. The run stops at the
                       limit, and the prompt asks the agent to stay within it.
  --worker-compaction-mode <mode>  Use self_compact_all or self_compact_sliding_window
                                   for Workflow workers only.
  --reasoning-effort <level>  Reasoning effort for the new agent, for models
                              whose catalog ID has no effort tier (for example
                              BYOK handles such as lc-openrouter/qwen/qwen4-max).
  --allowed-worker-models <ids>  Comma-separated models that Workflow workers
                                 may use. Defaults to the dreaming agent's own
                                 model; any other worker model is rejected.
  --lock-worker-effort  Ignore Workflow effort overrides. Workers on the dream
                        model inherit the parent's reasoning settings. Other
                        workers keep their model's preset settings, if any.
  --worker-tools <names>  Comma-separated default tools for Workflow workers
                          when the Workflow supplies no tool list.
                          Defaults to Bash, Read, Write, Edit.`;

function usageError(message: string): never {
  console.error(`${message}\n\n${DREAM_USAGE}`);
  process.exit(1);
}

function readPromptFile(path: string): string {
  if (!path.trim()) usageError("--prompt-file needs a path.");
  let prompt: string;
  try {
    prompt = readFileSync(resolve(path), "utf8");
  } catch {
    usageError(`Cannot read prompt file: ${path}`);
  }
  if (!prompt.trim()) usageError(`Prompt file is empty: ${path}`);
  return prompt;
}

export function expandDreamCommand(args: string[]): string[] {
  if (args[0] !== "dream") return args;
  const [first, ...options] = args.slice(1);
  if (first === "-h" || first === "--help") {
    console.log(DREAM_USAGE);
    process.exit(0);
  }
  const dir = first && !first.startsWith("-") ? first : undefined;
  const parsed = parseDreamOptions(dir ? options : args.slice(1));
  if ("error" in parsed) usageError(parsed.error);
  const {
    budget,
    promptFile,
    reasoningEffort,
    allowedWorkerModels,
    lockWorkerEffort,
    workerTools,
    rest,
  } = parsed;
  if (!dir && promptFile === undefined) {
    console.log(DREAM_USAGE);
    process.exit(1);
  }
  let prompt =
    promptFile === undefined ? dreamPrompt : readPromptFile(promptFile);
  if (!dir && prompt.includes("{{corpus}}")) {
    usageError("A trajectories directory is required for {{corpus}}.");
  }
  if (reasoningEffort !== undefined) {
    process.env.LETTA_DREAM_REASONING_EFFORT = reasoningEffort;
  }
  process.env[WORKFLOW_ALLOWED_MODELS_ENV] = allowedWorkerModels;
  if (
    lockWorkerEffort ||
    process.env[WORKFLOW_LOCK_WORKER_EFFORT_ENV] === "1"
  ) {
    process.env[WORKFLOW_LOCK_WORKER_EFFORT_ENV] = "1";
  }
  const tools = (workerTools ?? "Bash,Read,Write,Edit")
    .split(",")
    .map((tool) => tool.trim());
  if (tools.some((tool) => !tool) || new Set(tools).size !== tools.length) {
    usageError(
      "--worker-tools needs a comma-separated list of unique tool names.",
    );
  }
  process.env[WORKFLOW_DEFAULT_TOOLS_ENV] = tools.join(",");
  if (budget !== undefined) {
    const usd = Number(budget);
    if (!Number.isFinite(usd) || usd <= 0) {
      usageError("--budget-usd needs a positive number.");
    }
    const spendFile = join(tmpdir(), `letta-dream-spend-${process.pid}.json`);
    process.env.LETTA_RUN_MAX_COST_USD = String(usd);
    process.env.LETTA_RUN_SPEND_FILE = spendFile;
    if (
      promptFile === undefined ||
      (!prompt.includes("{{budget}}") && !prompt.includes("{{spendFile}}"))
    ) {
      prompt += `\n${dreamBudgetPrompt}`;
    }
    prompt = prompt
      .replaceAll("{{budget}}", String(usd))
      .replaceAll("{{spendFile}}", () => spendFile);
  }
  if (dir) {
    const corpus = resolve(dir);
    prompt = prompt.replaceAll("{{corpus}}", () => corpus);
  }
  return ["-p", prompt, ...DREAM_HEADLESS_FLAGS, ...rest];
}
