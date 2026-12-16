export const FORK_PROMPT_CHARACTER_LIMIT = 2_500;
export const FORK_PROMPT_TARGET_CHARACTERS = 1_000;

export function validateForkPrompt(
  prompt: string,
  forked: boolean,
): string | undefined {
  if (!forked || prompt.length <= FORK_PROMPT_CHARACTER_LIMIT) return;
  return `Forked task is ${prompt.length} characters; the limit is ${FORK_PROMPT_CHARACTER_LIMIT}. The worker already has this conversation and compact summaries of your tool calls. Keep forking and rewrite the task in under ${FORK_PROMPT_TARGET_CHARACTERS.toLocaleString("en-US")} characters: the specific ask, how the work is split, and anything the worker can't see.`;
}
