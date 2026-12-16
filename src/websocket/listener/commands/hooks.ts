import { createHash } from "node:crypto";
import { z } from "zod";
import { isToolEvent } from "@/hooks/types";
import {
  addHookMatcher,
  addSimpleHookMatcher,
  isUserHooksDisabled,
  loadMatchersWithSource,
  loadSimpleMatchersWithSource,
  removeHook,
  setHooksDisabled,
} from "@/hooks/writer";
import { settingsManager } from "@/settings-manager";
import type { HookSettingsView } from "@/types/terminal-customizations";
import { isProjectSettingsPathGlobal } from "@/utils/settings-path";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import type { ConversationRuntime } from "@/websocket/listener/types";

const hookEvent = z.enum([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionStart",
  "SessionEnd",
]);
const location = z.enum(["user", "project", "project-local"]);
const changeInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set-disabled"), disabled: z.boolean() }),
  z.object({
    action: z.literal("add"),
    event: hookEvent,
    location,
    command: z.string().trim().min(1),
    matcher: z.string().trim().optional(),
  }),
  z.object({ action: z.literal("remove"), event: hookEvent, id: z.string() }),
]);

function listHooks(event: z.infer<typeof hookEvent>, cwd: string) {
  const matchers = isToolEvent(event)
    ? loadMatchersWithSource(event, cwd)
    : loadSimpleMatchersWithSource(event, cwd);
  return matchers.map((hook) => ({
    id: createHash("sha256").update(JSON.stringify(hook)).digest("hex"),
    source: hook.source,
    index: hook.sourceIndex,
    matcher:
      "matcher" in hook && typeof hook.matcher === "string"
        ? hook.matcher
        : undefined,
    commands: hook.hooks,
  }));
}

let pending: Promise<unknown> = Promise.resolve();

export function manageHooks(runtime: ConversationRuntime, input: unknown) {
  const cwd = getConversationWorkingDirectory(
    runtime.listener,
    runtime.agentId,
    runtime.conversationId,
  );
  const operation = pending.then(async (): Promise<HookSettingsView> => {
    const change = input === undefined ? undefined : changeInput.parse(input);
    await Promise.all([
      settingsManager.loadProjectSettings(cwd),
      settingsManager.loadLocalProjectSettings(cwd),
    ]);
    const locations = location.options.filter(
      (entry) => entry !== "project" || !isProjectSettingsPathGlobal(cwd),
    );
    if (change?.action === "set-disabled") {
      setHooksDisabled(change.disabled);
    } else if (change?.action === "add") {
      if (!locations.includes(change.location))
        throw new Error(
          "This directory shares its settings with user settings.",
        );
      const hooks = [{ type: "command" as const, command: change.command }];
      if (isToolEvent(change.event))
        await addHookMatcher(
          change.event,
          { matcher: change.matcher || "*", hooks },
          change.location,
          cwd,
        );
      else
        await addSimpleHookMatcher(
          change.event,
          { hooks },
          change.location,
          cwd,
        );
    } else if (change?.action === "remove") {
      const hook = listHooks(change.event, cwd).find(
        (hook) => hook.id === change.id,
      );
      if (!hook)
        throw new Error(
          "Hook configuration changed. Reopen the hooks manager and try again.",
        );
      await removeHook(change.event, hook.index, hook.source, cwd);
    }
    if (change) await settingsManager.flush();
    return {
      disabled: isUserHooksDisabled(),
      locations,
      events: hookEvent.options.map((event) => ({
        event,
        acceptsMatcher: isToolEvent(event),
        hooks: listHooks(event, cwd).map(({ index: _index, ...hook }) => hook),
      })),
    };
  });
  pending = operation.catch(() => undefined);
  return operation;
}
