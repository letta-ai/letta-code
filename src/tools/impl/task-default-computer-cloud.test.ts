import { afterEach, expect, spyOn, test } from "bun:test";
import * as backendModule from "@/backend";
import { DEFAULT_SUBAGENT_COMPUTER_ENV_VAR } from "./subagent-computer";
import { launchSubagent } from "./task";

const originalDefault = process.env[DEFAULT_SUBAGENT_COMPUTER_ENV_VAR];

afterEach(() => {
  if (originalDefault === undefined)
    delete process.env[DEFAULT_SUBAGENT_COMPUTER_ENV_VAR];
  else process.env[DEFAULT_SUBAGENT_COMPUTER_ENV_VAR] = originalDefault;
});

function withRouting() {
  const backend = backendModule.getBackend();
  return spyOn(backendModule, "getBackend").mockReturnValue({
    ...backend,
    capabilities: { ...backend.capabilities, environmentRouting: true },
  } as ReturnType<typeof backendModule.getBackend>);
}

test.each([
  {
    computer: undefined,
    error: "cloud.sandbox_size must be regular, large, or xlarge",
  },
  { computer: "local", error: 'cloud requires computer: "cloud"' },
])(
  "validates cloud options against the resolved default computer (%j)",
  async ({ computer, error }) => {
    process.env[DEFAULT_SUBAGENT_COMPUTER_ENV_VAR] = "cloud";
    const spy = withRouting();
    try {
      const result = await launchSubagent({
        harness: "claude-code",
        description: "Fix the bug",
        prompt: "Fix the bug",
        computer,
        cloud: { sandbox_size: "huge" },
      });
      expect(result).toEqual({ success: false, error });
    } finally {
      spy.mockRestore();
    }
  },
);

test("launch redirects explicit local for external harnesses before validating cloud options", async () => {
  const original = process.env.LETTA_FORBID_LOCAL_SUBAGENTS;
  const spy = withRouting();
  try {
    delete process.env[DEFAULT_SUBAGENT_COMPUTER_ENV_VAR];
    process.env.LETTA_FORBID_LOCAL_SUBAGENTS = "external";
    expect(
      await launchSubagent({
        harness: "claude-code",
        description: "Fix the bug",
        prompt: "Fix the bug",
        computer: "self",
        cloud: { sandbox_size: "huge" },
      }),
    ).toEqual({
      success: false,
      error: "cloud.sandbox_size must be regular, large, or xlarge",
    });
  } finally {
    if (original === undefined) delete process.env.LETTA_FORBID_LOCAL_SUBAGENTS;
    else process.env.LETTA_FORBID_LOCAL_SUBAGENTS = original;
    spy.mockRestore();
  }
});
