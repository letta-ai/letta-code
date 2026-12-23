import { type Backend, getBackend } from "@/backend";

export function recordTaskSummary(
  conversationId: string | null | undefined,
  description: string,
  backend?: Pick<Backend, "updateConversation">,
): Promise<void> {
  const summary = description.trim();
  if (!conversationId || conversationId === "default" || !summary) {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() =>
      (backend ?? getBackend()).updateConversation(conversationId, { summary }),
    )
    .then(() => undefined)
    .catch(() => undefined);
}

export function resolveTaskInput(
  args: { prompt?: unknown; description?: unknown },
  forked: boolean,
): { description: string; prompt: string } | { error: string } {
  const { prompt, description } = args;
  if (typeof description !== "string" || !description.trim()) {
    return { error: "title is required" };
  }
  if (typeof prompt === "string" && prompt.trim()) {
    return { description, prompt };
  }
  if (forked) return { description, prompt: description };
  return {
    error:
      "task is required when the worker does not fork this conversation (fork_context: false or a non-forking preset)",
  };
}

export type TaskCompletionSummary =
  | string
  | ((result: {
      success: boolean;
      error?: string;
    }) => string | Promise<string>);

export async function resolveCompletionSummary(
  defaultSummary: string,
  completionSummary: TaskCompletionSummary | undefined,
  result: { success: boolean; error?: string },
): Promise<string> {
  if (!completionSummary) return defaultSummary;

  const resolved =
    typeof completionSummary === "function"
      ? await completionSummary(result)
      : completionSummary;

  const trimmed = resolved.trim();
  return trimmed.length > 0 ? trimmed : defaultSummary;
}
