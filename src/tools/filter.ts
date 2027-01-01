function parseToolNames(value: string): string[] {
  return value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

export function excludedClientTools(): ReadonlySet<string> {
  return new Set(parseToolNames(process.env.LETTA_EXCLUDED_CLIENT_TOOLS ?? ""));
}

class ToolFilterManager {
  private enabledTools: string[] | null = null;

  setEnabledTools(toolsString: string): void {
    this.enabledTools = parseToolNames(toolsString);
  }

  getEnabledTools(): string[] | null {
    return this.enabledTools === null ? null : [...this.enabledTools];
  }

  reset(): void {
    this.enabledTools = null;
  }
}

const FILTER_KEY = Symbol.for("@letta/toolFilter");

type GlobalWithFilter = typeof globalThis & {
  [key: symbol]: ToolFilterManager;
};

function getFilter(): ToolFilterManager {
  const global = globalThis as GlobalWithFilter;
  if (!global[FILTER_KEY]) {
    global[FILTER_KEY] = new ToolFilterManager();
  }
  return global[FILTER_KEY];
}

export const toolFilter = getFilter();
