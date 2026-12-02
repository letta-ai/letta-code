import { resolve } from "node:path";

export interface RunHeadlessCliOptions {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinLines?: string[];
  timeoutMs?: number;
}

export interface RunHeadlessCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function resolveHeadlessCliInvocation(): string[] {
  if (process.env.LETTA_TEST_BUILT_CLI) {
    return ["node", process.env.LETTA_TEST_BUILT_CLI];
  }
  return [
    process.execPath,
    `--config=${resolve(import.meta.dir, "..", "..", "bunfig.toml")}`,
    resolve(import.meta.dir, "..", "index.ts"),
  ];
}

export async function runHeadlessCli(
  options: RunHeadlessCliOptions,
): Promise<RunHeadlessCliResult> {
  const hasStdin = options.stdinLines !== undefined;
  const child = Bun.spawn(
    [...resolveHeadlessCliInvocation(), ...options.args],
    {
      cwd: options.cwd,
      env: options.env,
      stdin: hasStdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (hasStdin && child.stdin && typeof child.stdin !== "number") {
    for (const line of options.stdinLines ?? []) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  }
  const deadline = setTimeout(() => child.kill(), options.timeoutMs ?? 30_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

export function parseHeadlessStreamJsonEvents(
  stdout: string,
): Array<Record<string, unknown>> {
  return stdout
    .trim()
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
