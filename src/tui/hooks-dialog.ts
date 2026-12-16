import type { Focusable } from "@earendil-works/pi-tui";
import { pickerItem as item, Picker } from "@/tui/picker";
import { sanitizeLine } from "@/tui/sanitize";
import type { DialogHost, HostedDialog } from "@/tui/session-port";
import { theme } from "@/tui/theme";
import type { HookSettingsView } from "@/types/terminal-customizations";

type HookEventView = HookSettingsView["events"][number];
type HooksDialog = {
  settings?: HookSettingsView;
  event?: HookEventView["event"];
  busy?: boolean;
  error?: string;
};

const locations = {
  user: "User",
  project: "Project",
  "project-local": "Project local",
};

export function hooksDialog(
  host: DialogHost,
  dialog: HooksDialog,
): HostedDialog {
  const { settings, busy, error } = dialog;
  const { session } = host;
  const close = () => session.closeDialog();
  const messages = () =>
    busy
      ? [theme.dim("Loading hook settings…")]
      : error
        ? [theme.error(sanitizeLine(error))]
        : [];
  let active: Picker;
  let maxRows = 14;
  const show = (next: Picker) => {
    next.focused = active?.focused ?? false;
    next.setMaxRows(maxRows);
    active = next;
    host.render();
  };
  const root = () => show(events());
  const list = (event: HookEventView) => show(hooks(event));

  function addHook(event: HookEventView) {
    const back = () => list(event);
    const chooseLocation = (command: string, matcher?: string) => {
      show(
        new Picker(
          {
            title: () => "Save hook to",
            onSelect: ({ value }) => {
              const location = settings?.locations.find(
                (entry) => entry === value,
              );
              if (location)
                void session.changeHooks({
                  action: "add",
                  event: event.event,
                  location,
                  command,
                  matcher,
                });
            },
            onCancel: back,
          },
          settings?.locations.map((location) =>
            item(location, locations[location]),
          ),
        ),
      );
    };
    const enterCommand = (matcher?: string) =>
      show(
        new Picker(
          {
            title: () => "Hook shell command",
            text: () => true,
            onSelect: (_, command) => {
              if (command) chooseLocation(command, matcher);
            },
            onCancel: back,
          },
          [item("next", "Next")],
        ),
      );
    if (!event.acceptsMatcher) return enterCommand();
    show(
      new Picker(
        {
          title: () => "Match a tool name or pattern",
          text: () => true,
          body: () => [theme.dim("Leave empty to match all tools.")],
          onSelect: (_, matcher) => enterCommand(matcher),
          onCancel: back,
        },
        [item("next", "Next")],
      ),
    );
  }

  function hooks(event: HookEventView) {
    return new Picker(
      {
        title: () => event.event,
        body: messages,
        onSelect: ({ value }) => {
          if (busy) return;
          if (value === "add") return addHook(event);
          const hook = event.hooks.find((hook) => hook.id === value);
          if (!hook) return;
          show(
            new Picker(
              {
                title: () => `${event.event} · ${locations[hook.source]}`,
                body: () =>
                  hook.commands.map((command) =>
                    sanitizeLine(
                      command.type === "command"
                        ? command.command
                        : command.prompt,
                    ),
                  ),
                onSelect: ({ value }) => {
                  if (value === "remove")
                    void session.changeHooks({
                      action: "remove",
                      event: event.event,
                      id: hook.id,
                    });
                  else list(event);
                },
                onCancel: () => list(event),
              },
              [item("back", "Back"), item("remove", "Remove hook")],
            ),
          );
        },
        onCancel: root,
      },
      [
        item("add", "Add hook"),
        ...event.hooks.map((hook) => {
          const first = hook.commands[0];
          const label =
            first?.type === "command" ? first.command : first?.prompt;
          return item(
            hook.id,
            label ?? "(empty matcher)",
            [hook.matcher, locations[hook.source]].filter(Boolean).join(" · "),
          );
        }),
      ],
    );
  }

  function events() {
    return new Picker(
      {
        title: () => "Hooks",
        body: messages,
        onSelect: ({ value }) => {
          if (!settings || busy) return;
          if (value === "toggle")
            return void session.changeHooks({
              action: "set-disabled",
              disabled: !settings.disabled,
            });
          const event = settings.events.find((event) => event.event === value);
          if (event) list(event);
        },
        onCancel: close,
      },
      settings
        ? [
            item(
              "toggle",
              settings.disabled ? "Enable all hooks" : "Disable all hooks",
            ),
            ...settings.events.map((event) =>
              item(
                event.event,
                event.event,
                String(
                  event.hooks.reduce(
                    (count, hook) => count + hook.commands.length,
                    0,
                  ),
                ),
              ),
            ),
          ]
        : [],
    );
  }

  const event = settings?.events.find((event) => event.event === dialog.event);
  active = event ? hooks(event) : events();
  const view: HostedDialog & Focusable = {
    get focused() {
      return active.focused;
    },
    set focused(value) {
      active.focused = value;
    },
    get capturesViewportInput() {
      return active.capturesViewportInput;
    },
    invalidate: () => active.invalidate(),
    setMaxRows(rows) {
      maxRows = rows;
      active.setMaxRows(rows);
    },
    render: (width) => active.render(width),
    handleInput: (data) => active.handleInput(data),
  };
  return view;
}
