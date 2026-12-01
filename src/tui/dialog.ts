import { hostname } from "node:os";
import { type Component, Input, type SelectItem } from "@earendil-works/pi-tui";
import { formatReasoningEffortTag } from "@/agent/reasoning-effort-label";
import { type AskUserQuestion, isAskUserQuestions } from "@/ask-user-question";
import { completeLettaLogin } from "@/auth/complete-letta-login";
import { pollForToken, requestDeviceCode } from "@/auth/oauth";
import { sessionModelEffort } from "@/cli/app/session-model-selection";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { TerminalSession } from "@/cli/app/terminal-session";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { settingsManager } from "@/settings-manager";
import type { DiffPreview } from "@/types/protocol_v2";
import { Menu } from "./menu";
import { Panel } from "./panel";
import { safeText } from "./style";
import { toolOutput } from "./tool-output";

const item = (
  value: string,
  label = value,
  description?: string,
): SelectItem => ({
  value,
  label: safeText(label),
  description: description && safeText(description),
});
export function dialogIdentity(state: Snapshot) {
  return (
    state.approvals[0] ??
    state.question?.toolCallId ??
    state.picker ??
    state.skills ??
    state.memory ??
    (state.help ? "help" : state.login ? "login" : undefined)
  );
}
export function openDialog(
  store: TerminalSession,
  mount: (c: Component) => void,
  signal: AbortSignal,
  redraw: () => void,
  rows: () => number,
) {
  const s = store.snapshot();
  let preview = "";
  const inspect = (text: string) => {
    preview = text;
  };
  const input = (
    label: string,
    done: (v: string) => void,
    cancel: () => void,
  ) => {
    const field = new Input({
      prompt: label + " › ",
      placeholder: "Type a response",
    });
    field.onSubmit = (v) => {
      if (v.trim()) done(v);
    };
    field.onEscape = cancel;
    if (!signal.aborted) mount(new Panel(field, rows, ""));
  };
  const menu = (
    title: string,
    items: SelectItem[],
    choose: (v: string) => void,
    cancel: () => void,
    search = true,
  ) => {
    const widget = new Menu(
      safeText(title),
      items,
      choose,
      cancel,
      rows,
      search,
    );
    if (!signal.aborted) mount(new Panel(widget, rows, preview));
    return widget;
  };
  const questions = (
    qs: AskUserQuestion[],
    submit: (a: Record<string, string>) => void,
    cancel: () => void,
  ) => {
    const answers: Record<string, string> = {};
    function ask(index: number, selected = new Set<string>()) {
      const q = qs[index];
      if (!q) return submit(answers);
      const choices = q.options.map((o, i) =>
        item(
          String(i),
          (selected.has(o.label) ? "✓ " : "") + o.label,
          o.description,
        ),
      );
      choices.push(item("other", "Other…"));
      if (q.multiSelect && selected.size)
        choices.push(item("done", "Submit selections"));
      menu(
        q.question,
        choices,
        (key) => {
          if (key === "other")
            return input(
              "Other",
              (value) => {
                if (q.multiSelect) {
                  selected.add(value);
                  ask(index, selected);
                } else {
                  answers[q.question] = value;
                  ask(index + 1);
                }
              },
              () => ask(index, selected),
            );
          if (q.multiSelect && key !== "done") {
            const label = q.options[Number(key)]!.label;
            if (selected.has(label)) selected.delete(label);
            else selected.add(label);
            return ask(index, selected);
          }
          answers[q.question] = q.multiSelect
            ? [...selected].join(", ")
            : q.options[Number(key)]!.label;
          ask(index + 1);
        },
        cancel,
        false,
      );
    }
    ask(0);
  };
  const approval = s.approvals[0];
  if (approval) {
    const deny = () =>
      store.decide(approval, { behavior: "deny", message: "Denied by user" });
    if (
      approval.name === "AskUserQuestion" &&
      isAskUserQuestions(approval.input.questions)
    )
      return questions(
        approval.input.questions,
        (answers) =>
          store.decide(approval, {
            behavior: "allow",
            updatedInput: { ...approval.input, answers },
          }),
        deny,
      );
    const previews = (approval.context?.diffs ?? []) as DiffPreview[];
    inspect(toolOutput(approval.name, approval.input, previews));
    const suggestion = approval.context?.permissionSuggestions?.[0];
    const choices = [item("deny", "Deny"), item("allow", "Allow once")];
    choices.push(item("reason", "Deny with a reason…"));
    if (suggestion) choices.push(item("always", suggestion.text));
    menu(
      "Permission requested · " + approval.name,
      choices,
      (key) => {
        if (key === "reason")
          return input(
            "Reason",
            (message) => store.decide(approval, { behavior: "deny", message }),
            () => openDialog(store, mount, signal, redraw, rows),
          );
        if (key === "deny") return deny();
        store.decide(approval, {
          behavior: "allow",
          ...(key === "always" &&
            suggestion && { updatedPermissions: [suggestion.id] }),
        });
      },
      deny,
      false,
    );
  } else if (s.question) {
    const q = s.question;
    questions(
      q.questions,
      (answers) => void store.answer(q, answers),
      () => void store.answer(q),
    );
  } else if (s.picker) {
    const picker = s.picker;
    const close = () => store.closePicker();
    if (picker.kind === "model") {
      const entries = picker.models ?? [];
      const handles = picker.handles ?? [
        ...new Set(entries.map((entry) => entry.handle)),
      ];
      const showModels = () =>
        menu(
          picker.loading ? "Loading models…" : "Select model",
          handles.map((handle) =>
            item(handle, handle, handle === s.model ? "Current" : undefined),
          ),
          (handle) => {
            const slash = handle.indexOf("/");
            const alias = picker.aliases?.[handle.slice(0, slash)];
            const registry = alias ? alias + handle.slice(slash) : handle;
            const variants = entries.filter(
              (entry) => entry.handle === registry,
            );
            const select = (id?: string) =>
              void store.selectModel({
                handle,
                entry: variants.find((entry) => entry.id === id),
              });
            if (variants.length < 2) select(variants[0]?.id);
            else
              menu(
                handle,
                variants.map((entry) => {
                  const effort = sessionModelEffort(entry.updateArgs);
                  const label = effort
                    ? formatReasoningEffortTag(
                        effort,
                        variants.some(
                          (v) => sessionModelEffort(v.updateArgs) === "max",
                        ),
                      )
                    : entry.label;
                  return item(entry.id, label, entry.id);
                }),
                select,
                showModels,
              );
          },
          close,
        );
      showModels();
    } else {
      const items: SelectItem[] =
        picker.kind === "resume"
          ? [item("default", "Default conversation")]
          : [];
      const more = "load-more";
      let cursor: string | undefined;
      let loading = false;
      let generation = 0;
      let query = "";
      let debounce: ReturnType<typeof setTimeout> | undefined;
      const widget = menu(
        picker.kind === "agents" ? "Select agent" : "Resume conversation",
        [],
        (v) => {
          if (v === more) void load();
          else store.select(v);
        },
        close,
      );
      const load = async () => {
        if (loading || signal.aborted) return;
        loading = true;
        const version = generation;
        try {
          if (picker.kind === "agents") {
            const page = await store.listAgents(cursor, query);
            if (signal.aborted || version !== generation) return;
            items.push(
              ...page.agents.map((a) =>
                item(a.id, a.name ?? a.id, a.description ?? undefined),
              ),
            );
            cursor = page.nextCursor ?? undefined;
          } else {
            const page = await store.conversations.listConversations({
              agent_id: s.agentId,
              limit: 20,
              after: cursor,
              order: "desc",
              order_by: "last_run_completion",
              summary_search: query || undefined,
            });
            if (signal.aborted || version !== generation) return;
            items.push(...page.map((c) => item(c.id, c.summary ?? c.id)));
            cursor = page.length === 20 ? page.at(-1)?.id : undefined;
          }
          if (!signal.aborted) {
            widget.setItems(
              cursor ? [...items, item(more, "Load more…")] : items,
            );
            redraw();
          }
        } catch (error) {
          if (version === generation)
            menu(String(error), [item("close", "Close")], close, close);
        } finally {
          if (version === generation) loading = false;
        }
      };
      widget.onQuery = (value) => {
        generation++;
        query = value;
        loading = false;
        cursor = undefined;
        items.length = 0;
        if (picker.kind === "resume" && !value)
          items.push(item("default", "Default conversation"));
        clearTimeout(debounce);
        debounce = setTimeout(() => void load(), 120);
      };
      signal.addEventListener("abort", () => clearTimeout(debounce), {
        once: true,
      });
      void load();
    }
  } else if (s.skills) {
    menu(
      "Skills",
      s.skills.map((sk) =>
        item(sk.path, (sk.enabled ? "✓ " : "") + sk.name, sk.description),
      ),
      (path) => void store.toggleSkill(path),
      () => store.closeSkills(),
    );
  } else if (s.memory) {
    const entries = s.memory.entries;
    const close = () => store.closeMemory();
    const list = () => {
      inspect("");
      menu(
        "Memory",
        entries.map((e) => item(e.relative_path)),
        (path) => {
          const entry = entries.find((e) => e.relative_path === path);
          inspect(
            entry?.kind === "image"
              ? "Image file"
              : safeText(entry?.content ?? ""),
          );
          menu(path, [item("back", "Back")], list, list, false);
        },
        close,
      );
    };
    list();
  } else if (s.help) {
    const close = () => store.closeHelp();
    menu(
      "Commands",
      sessionCommands(s.device?.raw).map((c) => item(c.cmd, c.cmd, c.desc)),
      (cmd) => {
        close();
        void store.send(cmd);
      },
      close,
    );
  } else if (s.login) {
    const close = () => store.closeLogin();
    const status = (msg: string) =>
      menu(msg, [item("close", "Close")], close, close, false);
    if (process.env.LETTA_API_KEY) {
      status("Unset LETTA_API_KEY to sign in with a different account.");
      return;
    }
    status("Requesting login code…");
    void (async () => {
      const code = await requestDeviceCode();
      if (signal.aborted) return;
      status(code.verification_uri_complete + "\nCode: " + code.user_code);
      const tokens = await pollForToken(
        code.device_code,
        code.interval,
        code.expires_in,
        settingsManager.getOrCreateDeviceId(),
        hostname(),
        signal,
      );
      if (!signal.aborted) {
        await completeLettaLogin(tokens, { activateCloudBackend: false });
        close();
      }
    })().catch((err) => status(String(err)));
  }
}
