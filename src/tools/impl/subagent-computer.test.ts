import { expect, test } from "bun:test";
import {
  resolveLaunchComputer,
  resolveSubagentComputer,
} from "./subagent-computer";

const config = { fork: false, launchProfile: "default" } as const;

test.each(["local", "SELF"])(
  "explicit %s routes to a remote default for an external harness",
  (requested) => {
    const input = {
      requested,
      subagentType: "codex",
      externalHarness: true,
      config,
      env: { LETTA_FORBID_LOCAL_SUBAGENTS: "ExTeRnAl" },
    };
    expect(resolveSubagentComputer(input)).toEqual({
      computer: "cloud",
      source: "default",
    });
    expect(
      resolveSubagentComputer({
        ...input,
        env: { ...input.env, LETTA_DEFAULT_SUBAGENT_COMPUTER: "workstation" },
      }),
    ).toEqual({ computer: "workstation", source: "default" });
    expect(
      resolveSubagentComputer({ ...input, externalHarness: false }),
    ).toEqual({
      computer: undefined,
      source: "explicit",
    });
    expect(
      resolveLaunchComputer({ ...input, hasEnvironmentRouting: () => false })
        .error,
    ).toBeDefined();
  },
);

test.each(["1", "TRUE", "all"])(
  "mode %s redirects eligible native workers only for explicit local selectors",
  (mode) => {
    const resolve = (requested: string | undefined, subagentType: string) =>
      resolveSubagentComputer({
        requested,
        subagentType,
        config,
        env: { LETTA_FORBID_LOCAL_SUBAGENTS: mode },
      });
    expect(resolve("local", "general-purpose").computer).toBe("cloud");
    expect(resolve("local", "memory").computer).toBeUndefined();
    expect(resolve("self", "recall").computer).toBeUndefined();
    expect(resolve(undefined, "general-purpose").computer).toBeUndefined();
    expect(resolve("my-computer", "general-purpose")).toEqual({
      computer: "my-computer",
      source: "explicit",
    });
  },
);
