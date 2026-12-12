export interface FlagConflictCheck {
  when: unknown;
  message: string;
}

export function validateFlagConflicts(options: {
  guard: unknown;
  checks: FlagConflictCheck[];
}): void {
  const { guard, checks } = options;
  if (!guard) {
    return;
  }
  const firstConflict = checks.find((check) => Boolean(check.when));
  if (firstConflict) {
    throw new Error(firstConflict.message);
  }
}

export function validateConversationDefaultRequiresAgent(options: {
  specifiedConversationId: string | null | undefined;
  specifiedAgentId: string | null | undefined;
  forceNew: boolean | null | undefined;
}): void {
  const { specifiedConversationId, specifiedAgentId, forceNew } = options;
  if (specifiedConversationId === "default" && !specifiedAgentId && !forceNew) {
    throw new Error("--conv default requires --agent <agent-id>");
  }
}

interface StatelessStartupOptions {
  stateless: boolean | null | undefined;
  isHeadless: boolean;
  memfs: boolean | null | undefined;
  memfsStartup: string | null | undefined;
  forceNewAgent: boolean | null | undefined;
  hasExistingAgentSelector: boolean;
}

function validateStatelessStartupOptions(
  options: StatelessStartupOptions,
): void {
  if (!options.stateless) {
    return;
  }
  if (!options.isHeadless) {
    throw new Error("--stateless is only supported in headless mode");
  }
  if (options.memfs) {
    throw new Error("--stateless cannot be used with --memfs");
  }
  if (options.memfsStartup) {
    throw new Error("--stateless cannot be used with --memfs-startup");
  }
  if (options.forceNewAgent) {
    throw new Error(
      "--stateless is for existing agents and cannot be used with --new-agent",
    );
  }
  if (!options.hasExistingAgentSelector) {
    throw new Error("--stateless requires --agent, --name, or --conversation");
  }
}

const CLI_SANDBOX_PROFILES = [
  "off",
  "cross-agent",
  "read-only",
  "memory-write",
] as const;

type CliSandboxProfile = (typeof CLI_SANDBOX_PROFILES)[number];
export type ActiveCliSandboxProfile = Exclude<CliSandboxProfile, "off">;

function parseCliSandboxProfile(
  value: string | null | undefined,
): CliSandboxProfile | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if ((CLI_SANDBOX_PROFILES as readonly string[]).includes(value)) {
    return value as CliSandboxProfile;
  }
  throw new Error(
    `Invalid --sandbox value "${value}". Expected one of: ${CLI_SANDBOX_PROFILES.join(", ")}.`,
  );
}

interface SandboxStartupOptions {
  sandbox: string | null | undefined;
  isHeadless: boolean;
  computer?: string | null;
  ephemeral?: boolean | null;
  forceNewAgent?: boolean | null;
  specifiedAgentId?: string | null;
  specifiedAgentName?: string | null;
  specifiedConversationId?: string | null;
  hasExplicitMemoryDir?: boolean | null;
  env?: NodeJS.ProcessEnv;
}

export function validateSandboxStartupOptions(
  options: SandboxStartupOptions,
): ActiveCliSandboxProfile | null {
  const profile = parseCliSandboxProfile(options.sandbox);
  if (!profile || profile === "off") {
    return null;
  }

  if (!options.isHeadless) {
    throw new Error("--sandbox is only supported in headless mode");
  }

  if (options.computer?.trim()) {
    throw new Error("--sandbox cannot be used with --computer");
  }

  if (profile === "read-only") {
    return profile;
  }

  if (options.ephemeral) {
    throw new Error(
      `--sandbox ${profile} cannot be used with --ephemeral (use --sandbox read-only)`,
    );
  }

  if (options.forceNewAgent) {
    throw new Error(
      `--sandbox ${profile} cannot be used with --new-agent (requires --agent <id> or MEMORY_DIR/LETTA_MEMORY_DIR)`,
    );
  }

  const env = options.env ?? process.env;
  const hasExplicitMemoryDir =
    options.hasExplicitMemoryDir ??
    Boolean(env.MEMORY_DIR?.trim() || env.LETTA_MEMORY_DIR?.trim());
  const hasExplicitScope = Boolean(
    options.specifiedAgentId?.trim() || hasExplicitMemoryDir,
  );

  if (!hasExplicitScope) {
    if (options.specifiedConversationId) {
      throw new Error(
        `--sandbox ${profile} cannot be used with --conversation without --agent <id> or MEMORY_DIR/LETTA_MEMORY_DIR`,
      );
    }
    if (options.specifiedAgentName) {
      throw new Error(
        `--sandbox ${profile} cannot be used with --name without --agent <id> or MEMORY_DIR/LETTA_MEMORY_DIR`,
      );
    }
    throw new Error(
      `--sandbox ${profile} requires --agent <id> or MEMORY_DIR/LETTA_MEMORY_DIR`,
    );
  }

  return profile;
}

interface PrimaryStartupFlagOptions {
  specifiedConversationId: string | null | undefined;
  specifiedAgentId: string | null | undefined;
  specifiedAgentName: string | null | undefined;
  forceNewAgent: boolean | null | undefined;
  forceNewConversation: boolean | null | undefined;
  shouldResume?: boolean | null;
  stateless: boolean | null | undefined;
  ephemeral?: boolean | null;
  isHeadless: boolean;
  memfs: boolean | null | undefined;
  memfsStartup: string | null | undefined;
  sandbox?: string | null;
  computer?: string | null;
  hasExplicitMemoryDir?: boolean | null;
  env?: NodeJS.ProcessEnv;
}

export function validatePrimaryStartupFlagConflicts(
  options: PrimaryStartupFlagOptions,
): void {
  validateFlagConflicts({
    guard: options.ephemeral,
    checks: [
      {
        when: !options.isHeadless,
        message: "--ephemeral is only supported in headless mode",
      },
      {
        when:
          options.specifiedAgentId ||
          options.specifiedAgentName ||
          options.specifiedConversationId,
        message:
          "--ephemeral cannot be used with --agent, --name, or --conversation",
      },
      {
        when: options.forceNewAgent || options.forceNewConversation,
        message: "--ephemeral cannot be used with --new-agent or --new",
      },
      {
        when: options.stateless || options.memfs || options.memfsStartup,
        message:
          "--ephemeral cannot be used with --stateless, --memfs, or --memfs-startup",
      },
      {
        when: options.shouldResume,
        message: "--ephemeral cannot be used with --resume",
      },
    ],
  });
  validateStatelessStartupOptions({
    stateless: options.stateless,
    isHeadless: options.isHeadless,
    memfs: options.memfs,
    memfsStartup: options.memfsStartup,
    forceNewAgent: options.forceNewAgent,
    hasExistingAgentSelector: Boolean(
      options.specifiedAgentId ||
        options.specifiedAgentName ||
        options.specifiedConversationId,
    ),
  });

  validateFlagConflicts({
    guard:
      options.specifiedConversationId &&
      options.specifiedConversationId !== "default",
    checks: [
      {
        when: options.specifiedAgentId,
        message: "--conversation cannot be used with --agent",
      },
      {
        when: options.specifiedAgentName,
        message: "--conversation cannot be used with --name",
      },
      {
        when: options.forceNewAgent,
        message: "--conversation cannot be used with --new-agent",
      },
      {
        when: options.shouldResume,
        message: "--conversation cannot be used with --resume",
      },
    ],
  });

  validateFlagConflicts({
    guard: options.forceNewConversation,
    checks: [
      {
        when: options.specifiedConversationId,
        message: "--new cannot be used with --conversation",
      },
      {
        when: options.shouldResume,
        message: "--new cannot be used with --resume",
      },
    ],
  });

  validateSandboxStartupOptions({
    sandbox: options.sandbox,
    isHeadless: options.isHeadless,
    computer: options.computer,
    ephemeral: options.ephemeral,
    forceNewAgent: options.forceNewAgent,
    specifiedAgentId: options.specifiedAgentId,
    specifiedAgentName: options.specifiedAgentName,
    specifiedConversationId: options.specifiedConversationId,
    hasExplicitMemoryDir: options.hasExplicitMemoryDir,
    env: options.env,
  });
}
