import type { SDKToolUseMessage } from "@cursor/sdk";
import {
  createSecretStreamScrubber,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import { isRecord } from "@/utils/type-guards";
import {
  type ExternalToolResult,
  type ExternalWorkerListeners,
  emitProgress,
  parseToolInput,
  toolOutputText,
} from "./external-tool-call";

export type CursorToolEvent =
  | { type: "tool"; id: string; name: string; args: unknown }
  | { type: "tool_result"; result: ExternalToolResult };

function toolResult(event: SDKToolUseMessage): ExternalToolResult {
  const { result } = event;
  const failed = isRecord(result) && result.status === "error";
  const value =
    isRecord(result) && result.status === "success"
      ? result.value
      : failed
        ? result.error
        : result;
  const detail = isRecord(value) ? value : {};
  const exitCode = detail.exitCode;
  const shell = event.name === "shell" && typeof exitCode === "number";
  const output = shell
    ? [`Exit code: ${exitCode}`, detail.stdout, detail.stderr]
        .filter(Boolean)
        .join("\n")
    : toolOutputText(detail.message ?? detail.content ?? value);
  return {
    id: event.call_id,
    name: event.name,
    isError:
      event.status === "error" ||
      failed ||
      detail.isError === true ||
      (shell && (exitCode !== 0 || !!detail.signal)),
    output,
  };
}

export function createCursorTools(emit: (event: CursorToolEvent) => void) {
  const started = new Set<string>();
  const finished = new Set<string>();
  return (event: SDKToolUseMessage) => {
    const id = event.call_id;
    if (!started.has(id)) {
      started.add(id);
      emit({ type: "tool", id, name: event.name, args: event.args });
    }
    if (event.status !== "running" && !finished.has(id)) {
      finished.add(id);
      emit({ type: "tool_result", result: toolResult(event) });
    }
  };
}

export type CursorProgressEvent =
  | CursorToolEvent
  | { type: "text" | "reasoning"; text: string };

export function createCursorProgress(
  options: ExternalWorkerListeners,
  sensitive: Record<string, string>,
) {
  const redact = (value: string) => scrubSecretsFromString(value, sensitive);
  const text = createSecretStreamScrubber(sensitive);
  const reasoning = createSecretStreamScrubber(sensitive);
  const flush = () => {
    const tail = text.flush();
    const thought = reasoning.flush();
    if (tail) emitProgress(options.onText, tail);
    if (thought) emitProgress(options.onReasoning, thought);
  };
  return {
    flush,
    update(event: CursorProgressEvent) {
      if (event.type === "text" || event.type === "reasoning") {
        const delta = (event.type === "text" ? text : reasoning).push(
          event.text,
        );
        if (delta)
          emitProgress(
            event.type === "text" ? options.onText : options.onReasoning,
            delta,
          );
      } else if (event.type === "tool") {
        const args = redact(JSON.stringify(event.args ?? {}));
        emitProgress(options.onToolCall, {
          id: redact(event.id),
          name: redact(event.name),
          args: args.slice(0, 1000),
          input: parseToolInput(args),
        });
      } else if (event.type === "tool_result") {
        const result = event.result;
        emitProgress(options.onToolResult, {
          id: redact(result.id),
          name: result.name && redact(result.name),
          isError: result.isError,
          output: redact(result.output).slice(0, 8192),
        });
      }
    },
  };
}
