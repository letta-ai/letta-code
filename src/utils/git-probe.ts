import { execBounded } from "./bounded-process";

const PROBE_CONFIG = [
  "core.fsmonitor=false",
  "core.pager=cat",
  "diff.external=",
  "core.sshCommand=false",
  "credential.helper=",
  "log.showSignature=false",
  "gpg.program=false",
  "gpg.ssh.program=false",
  "gpg.x509.program=false",
  "status.submoduleSummary=false",
  "diff.submodule=short",
].flatMap((setting) => ["-c", setting]);

type ProbeOptions = {
  cwd: string;
  timeoutMs: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

export function gitMetadataProbe(args: string[], base = process.env) {
  const readHooksPath = args[0] === "config" && args.includes("core.hooksPath");
  return {
    args: [
      "--no-pager",
      "--no-optional-locks",
      ...PROBE_CONFIG,
      ...(readHooksPath ? [] : ["-c", "core.hooksPath=/dev/null"]),
      ...args,
    ],
    env: {
      ...base,
      GIT_CONFIG: undefined,
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  };
}

async function disableFilters(options: ProbeOptions): Promise<string[]> {
  const probe = gitMetadataProbe(
    ["config", "--includes", "--null", "--name-only", "--list"],
    options.env,
  );
  const { stdout } = await execBounded("git", probe.args, {
    ...options,
    env: probe.env,
  });
  const overrides: string[] = [];
  for (const key of new Set(stdout.split("\0"))) {
    if (!/^filter\.[\s\S]*\.(clean|smudge|process|required)$/.test(key))
      continue;
    if (/[=\r\n\uFFFD]/.test(key)) throw new Error("Invalid Git filter name");
    overrides.push(
      "-c",
      key.endsWith(".required") ? `${key}=false` : `${key}=`,
    );
  }
  return overrides;
}

export async function prepareGitProbe(args: string[], options: ProbeOptions) {
  const [command, ...rest] = args;
  if (command !== "status" && command !== "diff" && command !== "log") {
    return gitMetadataProbe(args, options.env);
  }
  const filters = command === "log" ? [] : await disableFilters(options);
  return gitMetadataProbe(
    [
      ...filters,
      command,
      ...(command === "status" ? [] : ["--no-ext-diff", "--no-textconv"]),
      "--ignore-submodules=dirty",
      ...rest,
    ],
    options.env,
  );
}

export async function execGitProbe(args: string[], options: ProbeOptions) {
  const probe = await prepareGitProbe(args, options);
  return execBounded("git", probe.args, { ...options, env: probe.env });
}
