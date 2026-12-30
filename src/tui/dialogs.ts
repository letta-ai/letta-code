import { hostname } from "node:os";
import { BorderedLoader } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/bordered-loader.js";
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/model-selector.js";
import { theme as piTheme } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {
  type Focusable,
  getKeybindings,
  isKeyRepeat,
  matchesKey,
  type SelectItem,
  SettingsList,
  Text,
} from "@earendil-works/pi-tui";
import type { CanUseToolResponse } from "@letta-ai/letta-agent-sdk";
import { isLocalAgentId } from "@/agent/agent-id";
import { formatReasoningEffortTag } from "@/agent/reasoning-effort-label";
import { type AskUserQuestion, isAskUserQuestions } from "@/ask-user-question";
import { completeLettaLogin } from "@/auth/complete-letta-login";
import { pollForToken, requestDeviceCode } from "@/auth/oauth";
import {
  sessionModelEffort,
  sessionModelVariants,
} from "@/cli/app/session-model-selection";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { Approval, Skill, Snapshot } from "@/cli/app/terminal-snapshot";
import { isShellTool } from "@/cli/helpers/tool-name-mapping";
import { settingsManager } from "@/settings-manager";
import { commandDialog } from "@/tui/command-dialogs";
import { pickerItem as item, Picker } from "@/tui/picker";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { DialogHost, HostedDialog, TuiSession } from "@/tui/session-port";
import { rule, settingsListTheme, theme } from "@/tui/theme";
import { isFileChangeTool, paintDiff, rawDiff } from "@/tui/tools";
import { getVersion } from "@/version";

export const DENIED_BY_USER = "Denied by user";
const reason = (error: unknown) =>
  sanitizeLine(error instanceof Error ? error.message : error);
const mark = (current: boolean, label: unknown) =>
  (current ? "✓ " : "  ") + sanitizeLine(label);

function workspaceTrustDialog(
  preview: string | undefined,
  decide: (response: CanUseToolResponse) => void,
) {
  const body = new Text(sanitizeText(preview), 0, 0);
  let columns = 0;
  let rows = 1;
  let page = 0;
  let displayed = -1;
  let last = -1;
  const denyKeys = ["n", "escape", "ctrl+c"] as const;
  return {
    invalidate: () => body.invalidate(),
    setMaxRows(max: number) {
      const size = Math.max(1, max - 2);
      if (size !== rows) page = 0;
      rows = size;
    },
    handleInput(data: string) {
      if (denyKeys.some((key) => matchesKey(data, key)))
        return decide({ behavior: "deny", message: DENIED_BY_USER });
      if (displayed !== page || isKeyRepeat(data)) return;
      if (matchesKey(data, "left") && page > 0) page--;
      else if (matchesKey(data, "right") && page < last) page++;
      else if (matchesKey(data, "y") && page === last)
        decide({ behavior: "allow" });
    },
    render(width: number) {
      if (columns !== width) page = 0;
      columns = width;
      const lines = body.render(width);
      last = Math.ceil(lines.length / rows) - 1;
      displayed = page;
      const pageHint = last > 0 ? `←/→ ${page + 1}/${last + 1} · ` : "";
      const approve = page === last ? "y approve · " : "";
      return [
        rule("TrustWorkspace", width, theme.accentBold),
        ...lines.slice(page * rows, (page + 1) * rows),
        rule(`${pageHint}${approve}n deny · esc cancel`, width),
      ];
    },
  };
}

export function approvalDialog(
  request: Approval,
  session: Pick<TuiSession, "snapshot" | "decide">,
) {
  const { name, input, context } = request;
  let decided = false;
  const decide = (response: CanUseToolResponse) => {
    if (decided || session.snapshot().approvals[0] !== request) return;
    decided = true;
    session.decide(request, response);
  };
  if (name === "TrustWorkspace")
    return workspaceTrustDialog(request.workspaceTrust, decide);
  if (name === "AskUserQuestion" && isAskUserQuestions(input.questions))
    return questionDialog(input.questions, (answers) => {
      const message = "Question dismissed";
      const updatedInput = { ...input, answers };
      if (!answers) decide({ behavior: "deny", message });
      else decide({ behavior: "allow", updatedInput });
    });
  const suggestion = context?.permissionSuggestions?.[0];
  const choices = [
    ["allow", "Yes"],
    ["always", suggestion?.text],
    ["deny", "No, and tell Letta Code what to do differently"],
  ].filter(([, label]) => label);
  const command = input.command ?? input.cmd;
  const shell = Array.isArray(command) ? command.join(" ") : command;
  const path = sanitizeLine(input.file_path ?? input.path ?? "");
  return new Picker(
    {
      title: () => {
        const more = session.snapshot().approvals.length - 1;
        const what = isShellTool(name) ? "Run this command" : `Allow ${name}`;
        return `${sanitizeLine(`${what} ${path}`)}?${more > 0 ? ` (+${more} waiting)` : ""}`;
      },
      hint: "enter select · esc deny · pgup/pgdn scroll transcript",
      digits: true,
      text: (value) => value === "deny",
      body: () => {
        if (isShellTool(name))
          return [`${theme.accent("$")} ${sanitizeText(shell)}`];
        const diff = isFileChangeTool(name)
          ? rawDiff(name, input, context?.diffs)
          : [];
        const json = sanitizeText(JSON.stringify(input, null, 2));
        return diff.length ? paintDiff(diff) : [theme.dim(json)];
      },
      onSelect: ({ value }, message) => {
        if (value === "deny")
          decide({ behavior: "deny", message: message || DENIED_BY_USER });
        else if (value === "always" && suggestion)
          decide({ behavior: "allow", updatedPermissions: [suggestion.id] });
        else decide({ behavior: "allow" });
      },
      onCancel: () => decide({ behavior: "deny", message: DENIED_BY_USER }),
    },
    choices.map(([value, label], at) =>
      item(value ?? "", `${at + 1}. ${label}`),
    ),
  );
}

export function questionDialog(
  questions: readonly AskUserQuestion[],
  done: (answers?: Record<string, string>) => void,
): Picker {
  const answers: Record<string, string> = {};
  let index = 0;
  let checked = new Set<string>();
  const current = () => questions[index] as AskUserQuestion;
  const items = (): SelectItem[] => {
    const { options, multiSelect } = current();
    const box = (value: string) =>
      multiSelect ? (checked.has(value) ? "[✓] " : "[ ] ") : "";
    const rows = options.map(({ label, description }, at) =>
      item(String(at), `${at + 1}. ${box(String(at))}${label}`, description),
    );
    rows.push(item("other", `${rows.length + 1}. Other`));
    return multiSelect ? [...rows, item("submit", "Submit")] : rows;
  };
  const picker: Picker = new Picker({
    title: () =>
      `${sanitizeLine(current().header)} (${index + 1}/${questions.length})`,
    digits: true,
    text: (value) => value === "other",
    body: () => [theme.bold(sanitizeText(current().question))],
    onSelect: ({ value }, text) => {
      const { options, multiSelect, question } = current();
      const label = (at: string) => options[Number(at)]?.label ?? "";
      const option = value !== "other" && value !== "submit";
      if (multiSelect && option) {
        if (!checked.delete(value)) checked.add(value);
        return picker.setItems(items());
      }
      const picked = multiSelect ? [...checked].sort().map(label) : [];
      const answer = option
        ? [label(value)]
        : text
          ? [...picked, text]
          : picked;
      if (!answer.length) return;
      answers[question] = answer.join(", ");
      if (++index === questions.length) return done({ ...answers });
      checked = new Set();
      picker.input.setValue("");
      picker.setItems(items(), "0");
    },
    onCancel: () => index < questions.length && done(),
  });
  picker.setItems(items());
  return picker;
}

function modelDialog(
  { session, tui }: DialogHost,
  state: Snapshot,
): HostedDialog {
  const close = () => session.closePicker();
  if (state.picker?.loading) {
    const loader = new BorderedLoader(tui, piTheme, "Loading models…");
    loader.onAbort = close;
    return loader;
  }
  type Params = ConstructorParameters<typeof ModelSelectorComponent>;
  type Model = NonNullable<Params[1]>;
  const catalog = () => {
    const picker = session.snapshot().picker;
    return (picker?.models ?? []).filter(
      (entry) =>
        !picker?.handles?.length || picker.handles.includes(entry.handle),
    );
  };
  const snapshot = () => {
    const entries = catalog();
    const seen = new Set<(typeof entries)[number]>();
    const activeId = session.snapshot().modelEntry?.id;
    const representatives = [];
    for (const entry of entries) {
      if (seen.has(entry)) continue;
      const variants = sessionModelVariants(entries, entry);
      if (variants.some((variant) => seen.has(variant))) continue;
      for (const variant of variants) seen.add(variant);
      representatives.push(
        variants.find((variant) => variant.id === activeId) ??
          variants.find((variant) => variant.isDefault) ??
          entry,
      );
    }
    return representatives.map(
      (entry) =>
        ({
          id: sanitizeLine(entry.id),
          name: sanitizeLine(entry.label),
          provider: sanitizeLine(entry.handle.split("/")[0]),
        }) as Model,
    );
  };
  const runtime: Pick<
    Params[2],
    "getAvailableSnapshot" | "getError" | "refresh"
  > = {
    getAvailableSnapshot: snapshot,
    getError: () => undefined,
    refresh: async ({ signal } = {}) => {
      await session.refreshModelPicker();
      return { errors: new Map(), aborted: signal?.aborted ?? false };
    },
  };
  const current = snapshot().find((model) => model.id === state.modelEntry?.id);
  let active: ModelSelectorComponent | Picker;
  const selector = new ModelSelectorComponent(
    tui,
    current,
    runtime as Params[2],
    [],
    (model) => {
      const entries = catalog();
      const entry = entries.find(
        (candidate) =>
          sanitizeLine(candidate.id) === model.id &&
          sanitizeLine(candidate.handle.split("/")[0]) === model.provider,
      );
      if (!entry) return;
      const variants = sessionModelVariants(entries, entry);
      const levels = new Map<string, typeof entry>();
      for (const variant of variants) {
        const level = sessionModelEffort(variant.updateArgs);
        if (level) levels.set(level, variant);
      }
      const select = (choice: typeof entry) =>
        void session.selectModel({ entry: choice, handle: choice.handle });
      if (levels.size < 2) return select(entry);
      const activeId = session.snapshot().modelEntry?.id;
      const activeEntry = variants.find((variant) => variant.id === activeId);
      const current = sessionModelEffort(activeEntry?.updateArgs);
      if (current && activeEntry) levels.set(current, activeEntry);
      const distinctMax = levels.has("max");
      const picker = new Picker({
        title: () => "Thinking Level",
        filter: true,
        onSelect: ({ value }) => {
          const choice = levels.get(value);
          if (choice) select(choice);
        },
        onCancel: close,
      });
      picker.setItems(
        Array.from(levels, ([level, variant]) => {
          const label = formatReasoningEffortTag(level, distinctMax);
          return item(
            level,
            mark(level === current, label),
            label === level ? variant.description : "Maximum reasoning effort",
          );
        }),
        current ?? sessionModelEffort(entry.updateArgs) ?? undefined,
      );
      active = picker;
      active.focused = true;
      tui.requestRender();
    },
    close,
  );
  if (state.agentId && isLocalAgentId(state.agentId)) {
    const hint = selector.children.find((child) => child instanceof Text);
    hint?.setText(
      theme.warning(
        "Use letta connect on the app-server host to add providers.",
      ),
    );
  }
  active = selector;
  let maxRows = Infinity;
  const view: HostedDialog & Focusable = {
    get focused() {
      return active.focused;
    },
    set focused(value) {
      active.focused = value;
    },
    invalidate: () => active.invalidate(),
    setMaxRows: (rows) => {
      maxRows = rows;
    },
    render: (width) => {
      if (active instanceof Picker) active.setMaxRows(maxRows);
      const lines = active.render(width);
      if (lines.length <= maxRows) return lines;
      const compact = lines.filter((line) => sanitizeLine(line));
      if (compact.length <= maxRows) return compact;
      const search = compact.findIndex((line) =>
        sanitizeLine(line).startsWith(">"),
      );
      const selected = compact.findIndex((line) =>
        sanitizeLine(line).startsWith("→"),
      );
      if (search < 0 || selected <= search) return compact.slice(0, maxRows);
      const start = Math.max(
        search + 1,
        selected - Math.floor((maxRows - 2) / 2),
      );
      return [
        compact[search] ?? "",
        ...compact.slice(start, start + maxRows - 1),
      ];
    },
    handleInput: (key) => active.handleInput(key),
    dispose: () => selector.dispose(),
  };
  return view;
}

const ago = (value?: string | null) =>
  value ? new Date(value).toLocaleDateString() : "never";

type PickerPage = { items: SelectItem[]; nextCursor: string | null };
type LoadPage = (cursor: string | null) => Promise<PickerPage>;

function switcher(
  host: DialogHost,
  title: string,
  sources: LoadPage[],
  items: SelectItem[] = [],
) {
  const known = new Set(items.map((item) => item.value));
  let disposed = false;
  let pending = 0;
  const more = new Set<() => void>();
  class Switcher extends Picker {
    dispose() {
      disposed = true;
      more.clear();
    }
    override handleInput(key: string) {
      super.handleInput(key);
      const kb = getKeybindings();
      if (
        this.query ||
        kb.matches(key, "tui.select.pageDown") ||
        this.selected === items.at(-1)
      )
        for (const next of [...more]) next();
    }
  }
  const picker = new Switcher(
    {
      title: () => title + (pending ? " · loading…" : ""),
      filter: true,
      onSelect: ({ value }) => value && host.session.select(value),
      onCancel: () => host.session.closePicker(),
    },
    items,
  );
  for (const load of sources) {
    let cursor: string | null = null;
    const visited = new Set<string | null>();
    async function next() {
      if (disposed || visited.has(cursor)) return;
      visited.add(cursor);
      more.delete(next);
      pending++;
      try {
        const page = await load(cursor);
        if (disposed) return;
        for (const row of page.items)
          if (!known.has(row.value)) {
            items.push(row);
            known.add(row.value);
          }
        cursor = page.nextCursor;
        if (cursor && !visited.has(cursor)) more.add(next);
      } catch (error) {
        if (!disposed) items.push(item("", `Error: ${reason(error)}`));
      } finally {
        pending--;
      }
      if (disposed) return;
      picker.setItems(items);
      host.render();
      if (picker.query && more.has(next)) void next();
    }
    void next();
  }
  return picker;
}
function agentsDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { session } = host;
  const current = state.agentId ?? "";
  const kinds = ["pinned", "cloud", "shared", "local"] as const;
  return switcher(
    host,
    "Switch agent",
    kinds
      .filter((kind) => kind !== "cloud" || !isLocalAgentId(current))
      .map((kind) => async (cursor) => {
        const { agents, nextCursor } = await (kind === "cloud"
          ? session.listAgents(cursor)
          : session.listAgentCollection(kind, cursor));
        return {
          nextCursor,
          items: agents.map(({ id, name, last_run_completion }) =>
            item(
              id,
              mark(id === current, name || id),
              `${kind} · ${ago(last_run_completion)} · ${id}`,
            ),
          ),
        };
      }),
  );
}
function resumeDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { conversations, conversationId } = host.session;
  const row = (id: string, about: string) =>
    item(id, mark(id === conversationId, id), about);
  return switcher(
    host,
    "Resume a conversation",
    [
      async (cursor) => {
        const rows = await conversations.listConversations({
          agent_id: state.agentId ?? "",
          limit: 50,
          order: "desc",
          after: cursor ?? undefined,
        });
        return {
          items: rows.map(({ id, summary, last_message_at, updated_at }) =>
            row(id, `${ago(last_message_at ?? updated_at)} · ${summary ?? ""}`),
          ),
          nextCursor: rows.length === 50 ? (rows.at(-1)?.id ?? null) : null,
        };
      },
    ],
    [row("default", "the agent's default conversation")],
  );
}

function memoryDialog({ session }: DialogHost, state: Snapshot): HostedDialog {
  const entries = state.memory?.entries ?? [];
  const items = entries
    .map((entry) =>
      item(entry.relative_path, entry.relative_path, entry.description),
    )
    .sort((a, b) => a.value.localeCompare(b.value));
  const content = (path?: string) => {
    const entry = entries.find((file) => file.relative_path === path);
    return sanitizeText(
      entry?.kind === "image" ? "(image)" : entry?.content,
    ).split("\n");
  };
  let file: SelectItem | undefined;
  const preview = new Text("", 0, 0);
  let offset = 0;
  let height = 1;
  class MemoryPicker extends Picker {
    override setMaxRows(rows: number) {
      super.setMaxRows(rows);
      height = Math.max(1, rows - 2);
    }
    override handleInput(key: string) {
      if (!file) return super.handleInput(key);
      const kb = getKeybindings();
      if (kb.matches(key, "tui.select.cancel")) file = undefined;
      else if (kb.matches(key, "tui.select.down")) offset++;
      else if (kb.matches(key, "tui.select.up")) offset--;
      else if (kb.matches(key, "tui.select.pageDown")) offset += height;
      else if (kb.matches(key, "tui.select.pageUp")) offset -= height;
    }
    override render(width: number) {
      if (!file) return super.render(width);
      const wrapped = preview.render(width);
      offset = Math.max(0, Math.min(offset, wrapped.length - height));
      return [
        rule(file.label, width),
        ...wrapped.slice(offset, offset + height),
        rule("↑↓ scroll · pgup/pgdn page · esc back", width),
      ];
    }
  }
  const picker: MemoryPicker = new MemoryPicker(
    {
      title: () => "Agent memory",
      filter: true,
      body: () => content(picker.selected?.value).map(theme.dim),
      onSelect: (entry) => {
        file = entry;
        preview.setText(content(entry.value).join("\n"));
        offset = 0;
      },
      onCancel: () => session.closeMemory(),
    },
    items,
  );
  return picker;
}

function helpDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const commands = sessionCommands(state.device?.raw);
  const close = () => host.session.closeHelp();
  const options = {
    title: () => `Letta Code v${getVersion()} · ${commands.length} commands`,
    hint: "enter use command · type to filter · esc close",
    filter: true,
    onSelect: ({ value }: SelectItem) => {
      close();
      host.draft(`${value} `);
    },
    onCancel: close,
  };
  const items = commands.map(({ cmd, desc }) => item(cmd, cmd, desc));
  return new Picker(options, items);
}

function loginDialog(host: DialogHost): HostedDialog {
  const abort = new AbortController();
  const close = () => host.session.closeLogin();
  let lines = ["Requesting authorization code…"];
  let url = "";
  const show = (...next: string[]) => {
    lines = next;
    if (!abort.signal.aborted) host.render();
  };
  const run = async () => {
    if (process.env.LETTA_API_KEY)
      throw new Error("LETTA_API_KEY is set; unset it to sign in with OAuth.");
    const device = await requestDeviceCode();
    if (abort.signal.aborted) return;
    url = device.verification_uri_complete;
    if (url) picker.setItems([item("open", "Open the browser again")]);
    const code = theme.warning(theme.bold(sanitizeLine(device.user_code)));
    show(`Your authorization code: ${code}`, theme.dim(sanitizeLine(url)));
    if (url) host.openUrl(url);
    const { device_code, interval, expires_in } = device;
    const id = settingsManager.getOrCreateDeviceId();
    const wait = [device_code, interval, expires_in, id, hostname()] as const;
    const tokens = await pollForToken(...wait, abort.signal);
    if (abort.signal.aborted) return;
    await completeLettaLogin(tokens, { activateCloudBackend: false });
    show(theme.success("✓ Signed in with Letta. Switch agents with /agents."));
    setTimeout(() => abort.signal.aborted || close(), 800);
  };
  const options = {
    title: () => "Sign in with Letta",
    body: () => lines,
    onSelect: () => host.openUrl(url),
    onCancel: close,
  };
  const picker = new Picker(options);
  void run().catch((error) => show(theme.error(`✗ ${reason(error)}`)));
  return Object.assign(picker, { dispose: () => abort.abort() });
}

function skillsDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { session } = host;
  const value = (skill: Skill) =>
    skill.fixed ? "installed" : skill.enabled ? "enabled" : "disabled";
  const items = (state.skills ?? []).map((skill) => ({
    id: skill.path,
    label: sanitizeLine(skill.label),
    description: sanitizeLine(skill.description),
    currentValue: value(skill),
    values: skill.fixed ? undefined : ["enabled", "disabled"],
  }));
  items.sort((a, b) => a.label.localeCompare(b.label));
  const shown = Math.max(2, Math.min(10, host.rows() - 10));
  const toggle = (id: string) => void session.toggleSkill(id);
  const rest = [
    settingsListTheme(),
    toggle,
    () => session.closeSkills(),
  ] as const;
  const list = new SettingsList(items, shown, ...rest, { enableSearch: true });
  return {
    invalidate: () => list.invalidate(),
    handleInput: (data: string) => list.handleInput(data),
    render: (width: number): string[] => [
      rule("Skills", width, theme.accentBold),
      ...list.render(width),
      rule("", width),
    ],
    update: (next: Snapshot) => {
      for (const skill of next.skills ?? [])
        list.updateValue(skill.path, value(skill));
    },
  };
}

type Make = (host: DialogHost, state: Snapshot) => HostedDialog;

export const DIALOGS: [name: string, key: (s: Snapshot) => unknown, Make][] = [
  [
    "approval",
    (state) => state.approvals[0],
    ({ session }, state) =>
      approvalDialog(state.approvals[0] as Approval, session),
  ],
  [
    "question",
    (state) => state.question?.toolCallId,
    ({ session }, { question }) =>
      questionDialog(question?.questions ?? [], (answers) => {
        if (question) void session.answer(question, answers);
      }),
  ],
  ["login", (state) => state.login || undefined, loginDialog],
  ["help", (state) => state.help || undefined, helpDialog],
  [
    "picker",
    (state) =>
      state.picker?.kind === "model"
        ? state.picker.loading
          ? "model-loading"
          : `model:${state.modelEntry?.id ?? ""}`
        : state.picker?.kind,
    (host, state) => {
      const kind = state.picker?.kind;
      const make = { model: modelDialog, agents: agentsDialog }[String(kind)];
      return (make ?? resumeDialog)(host, state);
    },
  ],
  ["command", (state) => state.dialog, commandDialog],
  ["skills", (state) => state.skills && true, skillsDialog],
  ["memory", (state) => state.memory?.entries, memoryDialog],
];
