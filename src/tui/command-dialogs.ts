import type { Focusable } from "@earendil-works/pi-tui";
import { sessionToolsets } from "@/cli/app/session-toolsets";
import type { SessionDialog, Snapshot } from "@/cli/app/terminal-snapshot";
import { hooksDialog } from "@/tui/hooks-dialog";
import { pickerItem as item, Picker } from "@/tui/picker";
import { sanitizeLine } from "@/tui/sanitize";
import type { DialogHost, HostedDialog } from "@/tui/session-port";
import { theme } from "@/tui/theme";
import type {
  ConnectProviderEntry,
  ConnectProviderField,
} from "@/types/protocol_v2";

type DialogOf<K extends SessionDialog["kind"]> = Extract<
  SessionDialog,
  { kind: K }
>;

const mark = (current: boolean, label: unknown) =>
  (current ? "✓ " : "  ") + sanitizeLine(label);

function toolsetDialog({ session }: DialogHost, state: Snapshot): Picker {
  const { options, current, preference } = sessionToolsets(state.device?.raw);
  const label = (id?: string) =>
    options.find((option) => option.id === id)?.label ?? id;
  const picker = new Picker({
    title: () => "Toolset",
    body: () =>
      options.length
        ? current
          ? [theme.dim(`Current toolset: ${sanitizeLine(label(current))}`)]
          : []
        : [theme.warning("This app server does not report toolsets.")],
    onSelect: ({ value }) => void session.send(`/toolset ${value}`),
    onCancel: () => session.closeDialog(),
  });
  picker.setItems(
    options.map((option) =>
      item(
        option.id,
        mark(option.id === preference, option.label),
        option.description,
      ),
    ),
    preference,
  );
  return picker;
}

function feedbackDialog({ session }: DialogHost): Picker {
  return new Picker(
    {
      title: () => "Send feedback to the Letta team",
      text: () => true,
      body: () => [theme.dim("Describe what happened, then press enter.")],
      onSelect: (_, text) => {
        if (!text) return;
        session.closeDialog();
        void session.send(`/feedback ${text}`);
      },
      onCancel: () => session.closeDialog(),
    },
    [item("send", "Send feedback")],
  );
}

function searchDialog({ session }: DialogHost, state: Snapshot): Picker {
  const dialog = state.dialog as DialogOf<"search">;
  const results = dialog.results ?? [];
  const query = sanitizeLine(dialog.query);
  const picker = new Picker(
    {
      title: () =>
        dialog.loading
          ? `Searching for "${query}"…`
          : dialog.results
            ? `${results.length} results for "${query}"`
            : "Search messages",
      hint: "enter search or open · ↑↓ results · esc close",
      text: (value) => value === "query",
      onSelect: ({ value }, text) => {
        if (value === "query") {
          if (text) void session.send(`/search ${text}`);
          return;
        }
        const result = results[Number(value)];
        if (result) session.openSearchResult(result);
      },
      onCancel: () => session.closeDialog(),
    },
    [
      item("query", "Search"),
      ...results.map((result, index) =>
        item(
          String(index),
          result.text,
          [
            result.conversation_id ?? "default",
            result.date ? new Date(result.date).toLocaleString() : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      ),
    ],
  );
  picker.input.setValue(dialog.query);
  return picker;
}

function findProvider(providers: ConnectProviderEntry[], name: string) {
  const wanted = name.trim().toLowerCase();
  return providers.find(
    (entry) =>
      entry.id === wanted ||
      entry.display_name.toLowerCase() === wanted ||
      entry.provider_names.includes(wanted),
  );
}

function connectDialog(host: DialogHost, state: Snapshot): HostedDialog {
  const { session } = host;
  const dialog = state.dialog as DialogOf<"connect">;
  const providers = dialog.providers ?? [];
  const close = () => session.closeDialog();
  const status = () =>
    dialog.busy
      ? [theme.dim(sanitizeLine(dialog.busy))]
      : dialog.error
        ? [theme.error(`✗ ${sanitizeLine(dialog.error)}`)]
        : [];
  let maxRows = 14;
  let active: Picker;
  const show = (next: Picker) => {
    next.focused = active?.focused ?? false;
    next.setMaxRows(maxRows);
    active = next;
    host.render();
  };
  const back = () => show(list());
  const name = (entry: ConnectProviderEntry) =>
    sanitizeLine(entry.display_name);

  const form = (
    entry: ConnectProviderEntry,
    fields: ConnectProviderField[],
    authMethodId?: string,
  ) => {
    const values: Record<string, string> = {};
    const step = (index: number) => {
      const field = fields[index];
      if (!field) {
        void session.changeProvider({
          action: "connect",
          providerId: entry.id,
          fields: values,
          ...(authMethodId ? { authMethodId } : {}),
        });
        return;
      }
      const optional = field.required === false;
      show(
        new Picker(
          {
            title: () =>
              `${name(entry)} · ${sanitizeLine(field.label)} (${index + 1}/${fields.length})`,
            mask: field.secret === true,
            text: () => true,
            body: () => [
              ...status(),
              theme.dim(
                optional
                  ? "Optional · press enter to skip"
                  : sanitizeLine(field.placeholder ?? "Required"),
              ),
            ],
            onSelect: (_, text) => {
              if (!text && !optional) return;
              if (text) values[field.key] = text;
              step(index + 1);
            },
            onCancel: back,
          },
          [item("next", index + 1 === fields.length ? "Connect" : "Next")],
        ),
      );
    };
    step(0);
  };

  const credentials = (entry: ConnectProviderEntry) => {
    if (entry.is_oauth)
      return show(
        new Picker(
          {
            title: () => name(entry),
            body: () => [
              `${name(entry)} signs in through the browser.`,
              `Run ${theme.accent(`letta connect ${sanitizeLine(entry.id)}`)} on the app-server host.`,
            ],
            onSelect: back,
            onCancel: back,
          },
          [item("back", "Back")],
        ),
      );
    const methods = entry.auth_methods ?? [];
    if (!methods.length) return form(entry, entry.fields ?? []);
    show(
      new Picker(
        {
          title: () => `${name(entry)} · sign-in method`,
          onSelect: ({ value }) => {
            const method = methods.find((option) => option.id === value);
            if (method) form(entry, method.fields, method.id);
          },
          onCancel: back,
        },
        methods.map((method) =>
          item(method.id, method.label, method.description),
        ),
      ),
    );
  };

  const choose = (entry: ConnectProviderEntry) => {
    if (!entry.connected.is_connected) return credentials(entry);
    show(
      new Picker(
        {
          title: () => `${name(entry)} · connected`,
          body: status,
          onSelect: ({ value }) => {
            if (value === "disconnect")
              void session.changeProvider({
                action: "disconnect",
                providerId: entry.id,
              });
            else if (value === "replace") credentials(entry);
            else back();
          },
          onCancel: back,
        },
        [
          item("replace", entry.is_oauth ? "Sign in again" : "Replace key"),
          item("disconnect", "Disconnect"),
          item("back", "Back"),
        ],
      ),
    );
  };

  const rows = () =>
    providers.map((entry) =>
      item(
        entry.id,
        mark(entry.connected.is_connected, entry.display_name),
        entry.connected.is_connected
          ? "connected"
          : entry.is_oauth
            ? "browser sign-in"
            : entry.description,
      ),
    );

  const list = () =>
    new Picker(
      {
        title: () => "Connect a provider",
        filter: true,
        body: status,
        onSelect: ({ value }) => {
          const entry = providers.find((provider) => provider.id === value);
          if (entry && !dialog.busy) choose(entry);
        },
        onCancel: close,
      },
      rows(),
    );

  active = list();
  const wanted = providers.length && !dialog.busy ? dialog.provider : undefined;
  const preselected = wanted ? findProvider(providers, wanted) : undefined;
  if (preselected) choose(preselected);
  else if (wanted) {
    active.input.setValue(wanted);
    active.setItems(rows());
  }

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
    setMaxRows: (rows) => {
      maxRows = rows;
      active.setMaxRows(rows);
    },
    render: (width) => active.render(width),
    handleInput: (key) => active.handleInput(key),
  };
  return view;
}

export function commandDialog(host: DialogHost, state: Snapshot): HostedDialog {
  switch (state.dialog?.kind) {
    case "hooks":
      return hooksDialog(host, state.dialog);
    case "connect":
      return connectDialog(host, state);
    case "search":
      return searchDialog(host, state);
    case "feedback":
      return feedbackDialog(host);
    default:
      return toolsetDialog(host, state);
  }
}
