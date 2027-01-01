import {
  createSecretStreamScrubber,
  type SecretStreamScrubber,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import { isRecord } from "@/utils/type-guards";
import {
  type AssistantPhase,
  type ExternalWorkerListeners,
  emitProgress,
  formatExternalToolCallArgs,
  toolOutputText,
} from "./external-tool-call";

const PROMPT_IDLE_MS = 15 * 60_000;
const STALLED_TOOL_MS = 60 * 60_000;
const TOOL_DRAIN_MS = 10_000;
const activity = new Set([
  "agent_message_chunk",
  "agent_message",
  "agent_thought_chunk",
  "agent_thought",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_output_chunk",
  "terminal_update",
  "plan",
  "plan_update",
  "compaction_update",
  "compaction_summary_chunk",
]);

function messageText(content: unknown) {
  return (Array.isArray(content) ? content : [content])
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

function insideMarkdownCode(text: string) {
  let fence = "";
  let ticks = 0;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const run = marker?.[1];
    const rest = marker?.[2] ?? "";
    if (fence) {
      if (run?.startsWith(fence) && !rest.trim()) fence = "";
      continue;
    }
    if (run && (run.startsWith("~") || !rest.includes("`"))) {
      fence = run;
      ticks = 0;
      continue;
    }
    if (!line.trim()) ticks = 0;
    for (let i = 0; i < line.length; ) {
      if (!ticks && line[i] === "\\") {
        i += 2;
      } else if (line[i] === "`") {
        const start = i;
        while (line[i] === "`") i++;
        if (!ticks) ticks = i - start;
        else if (ticks === i - start) ticks = 0;
      } else i++;
    }
  }
  return Boolean(fence || ticks);
}

export function createTurnProgress(
  options: ExternalWorkerListeners,
  secrets: Record<string, string>,
  controller: AbortController,
) {
  const scrub = (value: string) => scrubSecretsFromString(value, secrets);
  const tools = new Map<
    string,
    {
      name: string;
      output?: unknown;
      chunks?: string;
      scrubber?: SecretStreamScrubber;
    }
  >();
  const completed = new Set<string>();
  const running = new Set<string>();
  const compactions = new Set<string>();
  let drained: (() => void) | undefined;
  let report = "";
  let messageStart = 0;
  let messageId: string | undefined;
  let segmentStart = 0;
  let hasActivity = false;
  let timer: ReturnType<typeof setTimeout>;

  function closeText(phase: AssistantPhase) {
    const segment = report.slice(segmentStart);
    segmentStart = report.length;
    if (!messageId) messageStart = segmentStart;
    if (segment.trim()) emitProgress(options.onText, scrub(segment), phase);
  }

  function reset() {
    if (drained) return;
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error("Antigravity session/prompt timed out")),
      running.size ? STALLED_TOOL_MS : PROMPT_IDLE_MS,
    );
  }
  reset();
  return {
    get hasActivity() {
      return hasActivity;
    },
    update(update: Record<string, unknown>) {
      const kind = update.sessionUpdate;
      if (kind === "notice") {
        const notice = [update.title, update.description]
          .filter((value) => typeof value === "string")
          .join("\n");
        if (notice) emitProgress(options.onText, scrub(notice), "notice");
        return;
      }
      if (
        kind === "user_message" ||
        kind === "user_message_chunk" ||
        kind === "agent_thought" ||
        kind === "agent_thought_chunk" ||
        kind === "plan" ||
        kind === "plan_update"
      )
        closeText("commentary");
      if (typeof kind !== "string" || !activity.has(kind)) return;
      if (
        kind === "compaction_update" &&
        update.status === "completed" &&
        typeof update.compactionId === "string"
      ) {
        if (compactions.has(update.compactionId)) return;
        compactions.add(update.compactionId);
      }
      hasActivity = true;
      const id = update.toolCallId;
      if (
        (kind === "tool_call" ||
          kind === "tool_call_update" ||
          kind === "tool_call_content_chunk") &&
        typeof id === "string"
      ) {
        if (completed.has(id)) return;
        let tool = tools.get(id);
        if (!tool) {
          if (messageId || !insideMarkdownCode(report.slice(segmentStart)))
            closeText("commentary");
          const label = update.name ?? update.title;
          const name =
            typeof label === "string" ? scrub(label) : "Antigravity tool";
          tool = { name };
          tools.set(id, tool);
          emitProgress(options.onToolCall, {
            id,
            name,
            args: scrub(formatExternalToolCallArgs(update.rawInput)),
          });
        }
        if (kind === "tool_call_content_chunk" && isRecord(update.content)) {
          const content =
            update.content.type === "content"
              ? update.content.content
              : update.content;
          tool.scrubber ??= createSecretStreamScrubber(secrets);
          const chunk = tool.scrubber.push(messageText(content));
          tool.chunks = ((tool.chunks ?? "") + chunk).slice(-64_000);
        } else {
          tool.output = update.rawOutput ?? update.content ?? tool.output;
        }
        if (update.status === "in_progress") running.add(id);
        if (
          update.status === "completed" ||
          update.status === "failed" ||
          update.status === "cancelled"
        ) {
          running.delete(id);
          tools.delete(id);
          completed.add(id);
          emitProgress(options.onToolResult, {
            id,
            name: tool.name,
            isError:
              update.status !== "completed" ||
              (isRecord(tool.output) &&
                typeof tool.output.exit_code === "number" &&
                tool.output.exit_code !== 0),
            output:
              tool.output !== undefined
                ? scrub(toolOutputText(tool.output))
                : (tool.chunks ?? "") + (tool.scrubber?.flush() ?? ""),
          });
          if (!tools.size) drained?.();
        }
      }
      reset();
      if (kind === "agent_message_chunk" || kind === "agent_message") {
        let value = messageText(update.content);
        if (!value) return;
        if (!report) emitProgress(options.onModelOutput);
        const id =
          (typeof update.messageId === "string" && update.messageId) ||
          undefined;
        if (id && messageId && id !== messageId) closeText("commentary");
        if (segmentStart === report.length && id !== messageId) {
          messageStart = segmentStart;
          messageId = id;
        }
        messageId ??= id;
        if (kind === "agent_message") {
          const previous = report.slice(messageStart);
          if (value.startsWith(previous)) value = value.slice(previous.length);
          else if (messageId !== undefined) {
            report = report.slice(0, messageStart);
            segmentStart = messageStart;
          }
          if (messageId === undefined)
            messageStart = report.length + value.length;
        }
        report += value;
      }
    },
    async drain(signal: AbortSignal) {
      if (!tools.size || signal.aborted) return;
      clearTimeout(timer);
      const { promise, resolve } = Promise.withResolvers<void>();
      drained = resolve;
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () =>
          controller.abort(
            new Error("Antigravity ended with unfinished tools"),
          ),
        TOOL_DRAIN_MS,
      );
      try {
        await promise;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    finish() {
      clearTimeout(timer);
      closeText("final_answer");
      return scrub(report);
    },
  };
}
