import { matchesKey, SettingsList, Text } from "@earendil-works/pi-tui";
import type { LettaCodeModelEntry } from "@letta-ai/letta-agent-sdk";
import { formatReasoningEffortTag } from "@/agent/reasoning-effort-label";
import {
  modelLabelWithoutEffort,
  sessionModelEffort,
} from "@/cli/app/session-model-selection";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { Skill } from "@/cli/app/terminal-snapshot";
import { type Choice, Picker } from "@/tui/picker";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { settingsListTheme, theme } from "@/tui/theme";
import type { MemoryFileEntry } from "@/types/protocol_v2";
export class ModelSelector extends Picker {
  constructor(private session: TuiSession) {
    super("Select model", () => session.closePicker());
    const catalog = session.snapshot().picker;
    const entries = catalog?.models ?? [];
    const handles = catalog?.handles ?? new Set(entries.map((e) => e.handle));
    const models: Choice[] = [];
    for (const handle of handles) {
      const canonical = handle.replace(
        /^[^/]+/,
        (alias: string) => catalog?.aliases?.[alias] ?? alias,
      );
      const available = entries.filter(
        (e) => e.handle === canonical || e.handle === handle,
      );
      const groups = Map.groupBy(available, (e) =>
        JSON.stringify([
          e.updateArgs?.context_window,
          e.updateArgs?.service_tier,
        ]),
      );
      if (!groups.size) groups.set("", []);
      for (const variants of groups.values()) {
        const entry = variants[0];
        const label = modelLabelWithoutEffort(entry?.label) ?? handle;
        const choose = (e?: LettaCodeModelEntry) =>
          void session.selectModel({ entry: e, handle });
        const max = variants.some(
          (e) => sessionModelEffort(e.updateArgs) === "max",
        );
        models.push({
          label,
          description: entry?.description,
          choose: () => {
            if (variants.length < 2) return choose(entry);
            this.page(
              "Reasoning effort",
              variants.map((e) => ({
                label: formatReasoningEffortTag(
                  sessionModelEffort(e.updateArgs) ?? "Default",
                  max,
                ),
                choose: () => choose(e),
              })),
            );
          },
        });
      }
    }
    this.replace(models);
  }

  override handleInput(data: string) {
    if (matchesKey(data, "ctrl+r")) void this.session.refreshModelPicker();
    else super.handleInput(data);
  }
}

export function catalogPicker(
  session: TuiSession,
  kind: "agents" | "resume",
  render: () => void,
) {
  const picker = new Picker(
    kind === "agents" ? "Agents" : "Conversations",
    () => session.closePicker(),
  );
  const choice = (id: string, label: string): Choice => ({
    label,
    description: id,
    choose: () => session.select(id),
  });
  const choices: Choice[] =
    kind === "resume" ? [choice("default", "Default conversation")] : [];
  let loading = false;
  async function load(cursor?: string) {
    if (loading) return;
    loading = true;
    try {
      let next: string | null | undefined;
      if (kind === "agents") {
        const page = await session.listAgents(cursor ?? null);
        choices.push(...page.agents.map((a) => choice(a.id, a.name || a.id)));
        next = page.nextCursor;
      } else {
        const page = await session.conversations.listConversations({
          agent_id: session.snapshot().agentId ?? "",
          limit: 50,
          order: "desc",
          order_by: "last_run_completion",
          after: cursor,
        });
        choices.push(...page.map((c) => choice(c.id, c.summary || c.id)));
        next = page.length === 50 ? page.at(-1)?.id : undefined;
      }
      picker.replace(
        next
          ? [...choices, { label: "Load more…", choose: () => void load(next) }]
          : choices,
      );
    } catch (error) {
      const retry = () => void load(cursor);
      picker.replace([
        ...choices,
        { label: "Retry", description: String(error), choose: retry },
      ]);
    } finally {
      loading = false;
      render();
    }
  }
  void load();
  return picker;
}

export const SHORTCUTS: [string, string][] = [
  ["/", "Open command autocomplete"],
  ["@", "Open file autocomplete"],
  ["Enter", "Send message"],
  ["Shift+Enter", "Insert newline"],
  ["Esc", "Interrupt the current turn / close dialog"],
  ["Ctrl+C", "Clear input / exit (double press)"],
  ["Shift+Tab", "Cycle permission mode"],
  ["Tab", "Autocomplete / cycle reasoning effort on empty input"],
  ["↑ / ↓", "Input history / recall queued message"],
  ["Ctrl+T", "Expand or collapse reasoning"],
  ["Ctrl+R", "Expand or collapse system reminders"],
  ["Ctrl+O", "Expand or collapse tool output"],
  ["PgUp / PgDn", "Scroll the transcript"],
  ["Ctrl+Shift+F", "Search the transcript"],
  ["Ctrl+Home / Ctrl+End", "Jump to top / latest message"],
];

export class HelpDialog extends Picker {
  constructor(session: TuiSession) {
    const commands = sessionCommands(session.snapshot().device?.raw);
    const close = () => session.closeHelp();
    super(`Commands · Shortcuts (${SHORTCUTS.length})`, close);
    const rows = [
      ...commands.map((c) => [c.cmd, c.desc] as const),
      ...SHORTCUTS,
    ];
    this.replace(
      rows.map(([label, description]) => ({
        label,
        description,
        choose: close,
      })),
    );
  }
}

export class SkillsDialog extends SettingsList {
  private room = 8;
  constructor(skills: readonly Skill[], session: TuiSession) {
    super(
      skills.map((s) => ({
        id: s.path,
        label: sanitizeLine(s.label),
        description: sanitizeLine(s.description),
        currentValue: s.fixed
          ? "installed"
          : s.enabled
            ? "enabled"
            : "disabled",
        values: s.fixed ? undefined : ["enabled", "disabled"],
      })),
      3,
      settingsListTheme,
      (id) => void session.toggleSkill(id),
      () => session.closeSkills(),
      { enableSearch: true },
    );
  }
  setMaxRows(rows: number) {
    this.room = rows;
  }
  override render(width: number) {
    return [
      theme.accent(`─ Skills ${"─".repeat(Math.max(0, width - 9))}`),
      ...super.render(width).slice(0, this.room - 2),
      theme.dim("─".repeat(width)),
    ];
  }
}

export class MemoryViewer extends Picker {
  constructor(entries: readonly MemoryFileEntry[], close: () => void) {
    super("Memory", close);
    const files = entries.map((entry) => ({
      label: entry.relative_path,
      choose: () => {
        const preview = new Text(
          entry.kind === "image" ? "(image)" : sanitizeText(entry.content),
          0,
          0,
        );
        this.page(entry.relative_path, [], (width) => [
          ...preview.render(width),
        ]);
      },
    }));
    this.replace(files);
  }
}
