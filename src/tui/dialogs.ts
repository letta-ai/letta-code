import { hostname } from "node:os";
import { BorderedLoader } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/bordered-loader.js";
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/model-selector.js";
import { ThinkingSelectorComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/thinking-selector.js";
import { theme as piTheme } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {
  type Focusable,
  type SelectItem,
  SettingsList,
  type TUI,
} from "@earendil-works/pi-tui";
import type { CanUseToolResponse } from "@letta-ai/letta-agent-sdk";
import { isLocalAgentId } from "@/agent/agent-id";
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
import { type Dialog, Picker } from "@/tui/picker";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { rule, settingsListTheme, theme } from "@/tui/theme";
import { isFileChangeTool, paintDiff, rawDiff } from "@/tui/tools";
import { getVersion } from "@/version";

export type DialogHost = {
  session: TuiSession;
  tui: TUI;
  render: () => void;
  draft: (text: string) => void;
  openUrl: (url: string) => void;
  rows: () => number;
};
export type HostedDialog = Dialog & { update?(state: Snapshot): void };

export const DENIED_BY_USER = "Denied by user";
const reason = (error: unknown) =>
  sanitizeLine(error instanceof Error ? error.message : error);
const mark = (current: boolean, label: unknown) =>
  (current ? "✓ " : "  ") + sanitizeLine(label);
const item = (value: string, label: unknown, about?: unknown): SelectItem => ({
  value,
  label: sanitizeText(label).replace(/\n/g, " "),
  description: sanitizeLine(about ?? ""),
});

export function approvalDialog(
  request: Approval,
  session: Pick<TuiSession, "snapshot" | "decide">,
): Picker {
  const { name, input, context } = request;
  let decided = false;
  const decide = (response: CanUseToolResponse) => {
    if (decided || session.snapshot().approvals[0] !== request) return;
    decided = true;
    session.decide(request, response);
  };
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
  const runtime = {
    getAvailableSnapshot: snapshot,
    getError: () => undefined,
    refresh: async ({ signal }: { signal: AbortSignal }) => {
      await session.refreshModelPicker();
      return { errors: new Map(), aborted: signal.aborted };
    },
  };
  const current = snapshot().find((model) => model.id === state.modelEntry?.id);
  let active: ModelSelectorComponent | ThinkingSelectorComponent;
  const selector = new ModelSelectorComponent(
    tui,
    current,
    runtime as unknown as Params[2],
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
      type Level = ConstructorParameters<typeof ThinkingSelectorComponent>[0];
      const levels = new Map<Level, typeof entry>();
      for (const variant of variants) {
        const level = sessionModelEffort(variant.updateArgs);
        if (level) levels.set(level === "none" ? "off" : level, variant);
      }
      const select = (choice: typeof entry) =>
        void session.selectModel({ entry: choice, handle: choice.handle });
      if (levels.size < 2) return select(entry);
      const level = sessionModelEffort(entry.updateArgs);
      active = new ThinkingSelectorComponent(
        level && level !== "none" ? level : "off",
        [...levels.keys()],
        (picked) => {
          const choice = levels.get(picked);
          if (choice) select(choice);
        },
        close,
      );
      active.focused = true;
      tui.requestRender();
    },
    close,
  );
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

function switcher(
  host: DialogHost,
  title: string,
  pages: Promise<SelectItem[]>[],
) {
  const { session } = host;
  const items: SelectItem[] = [];
  let pending = pages.length;
  const picker = new Picker({
    title: () => title + (pending ? " · loading…" : ""),
    filter: true,
    onSelect: ({ value }) => value && session.select(value),
    onCancel: () => session.closePicker(),
  });
  const add = (rows: SelectItem[]) => {
    const known = new Set(items.map((row) => row.value));
    items.push(...rows.filter((row) => !known.has(row.value)));
    pending--;
    picker.setItems(items);
    host.render();
  };
  for (const page of pages)
    void page.then(add, (error) => add([item("", `Error: ${reason(error)}`)]));
  return picker;
}

function agentsDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { session } = host;
  const current = state.agentId ?? "";
  const kinds = ["pinned", "cloud", "shared", "local"] as const;
  const pages = kinds
    .filter((kind) => !isLocalAgentId(current) || kind !== "cloud")
    .map(async (kind) => {
      const { agents } = await (kind === "cloud"
        ? session.listAgents(null)
        : session.listAgentCollection(kind, null));
      return agents.map(({ id, name, last_run_completion: ran }) =>
        item(
          id,
          mark(id === current, name || id),
          `${kind} · ${ago(ran)} · ${id}`,
        ),
      );
    });
  return switcher(host, "Switch agent", pages);
}

function resumeDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { conversations, conversationId } = host.session;
  const row = (id: string, about: string) =>
    item(id, mark(id === conversationId, id), about);
  const query = {
    agent_id: state.agentId ?? "",
    limit: 50,
    order: "desc",
  } as const;
  const page = conversations
    .listConversations(query)
    .then((rows) =>
      rows.map(({ id, summary, last_message_at, updated_at }) =>
        row(id, `${ago(last_message_at ?? updated_at)} · ${summary ?? ""}`),
      ),
    );
  const first = [row("default", "the agent's default conversation")];
  return switcher(host, "Resume a conversation", [
    Promise.resolve(first),
    page,
  ]);
}

function memoryDialog({ session }: DialogHost, state: Snapshot): HostedDialog {
  const entries = state.memory?.entries ?? [];
  const items = entries.map((entry) =>
    item(entry.relative_path, entry.relative_path, entry.description),
  );
  items.sort((a, b) => a.value.localeCompare(b.value));
  const picker: Picker = new Picker(
    {
      title: () => "Agent memory",
      filter: true,
      body: () => {
        const path = picker.selected?.value;
        const entry = entries.find((file) => file.relative_path === path);
        const text = entry?.kind === "image" ? "(image)" : entry?.content;
        return sanitizeText(text).trim().split("\n").map(theme.dim);
      },
      onSelect: () => session.closeMemory(),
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
    url = device.verification_uri_complete;
    const code = theme.warning(theme.bold(sanitizeLine(device.user_code)));
    show(`Your authorization code: ${code}`, theme.dim(sanitizeLine(url)));
    host.openUrl(url);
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
  void run().catch((error) => show(theme.error(`✗ ${reason(error)}`)));
  const picker = new Picker(options, [item("open", "Open the browser again")]);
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
      state.picker?.kind === "model" && state.picker.loading
        ? "model-loading"
        : state.picker?.kind,
    (host, state) => {
      const kind = state.picker?.kind;
      const make = { model: modelDialog, agents: agentsDialog }[String(kind)];
      return (make ?? resumeDialog)(host, state);
    },
  ],
  ["skills", (state) => state.skills && true, skillsDialog],
  ["memory", (state) => state.memory?.entries, memoryDialog],
];
