const ROUTER_SUBCOMMANDS = [
  "version",
  "update",
  "upgrade",
  "memory",
  "memfs",
  "agents",
  "model",
  "models",
  "usage",
  "permissions",
  "trust",
  "app-server",
  "messages",
  "steps",
  "mcp",
  "computers",
  "environments",
  "envs",
  "mods",
  "sandbox",
  "variable",
  "secret",
  "teleport",
  "server",
  "feedback",
  "remote",
  "connect",
  "backend",
  "setup",
  "install",
  "shared-memory",
  "skills",
  "monitors",
  "cron",
  "channels",
  "channel-gateway",
  "local-backend",
  "trajectories",
  "trajectory",
] as const;

export type RouterSubcommand = (typeof ROUTER_SUBCOMMANDS)[number];

const ROUTER_SUBCOMMAND_SET = new Set<string>(ROUTER_SUBCOMMANDS);

export const NON_DREAM_SUBCOMMANDS = new Set<string>([
  ...ROUTER_SUBCOMMANDS,
  "--update",
  "--upgrade",
]);

export function isRouterSubcommand(
  value: string | undefined,
): value is RouterSubcommand {
  return value !== undefined && ROUTER_SUBCOMMAND_SET.has(value);
}
