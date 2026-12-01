import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { expandDreamCommand } from "@/cli/subcommands/dream";

describe("expandDreamCommand", () => {
  afterEach(() => {
    delete process.env.LETTA_RUN_MAX_COST_USD;
    delete process.env.LETTA_RUN_SPEND_FILE;
  });

  test("leaves other commands unchanged", () => {
    const args = ["-p", "hello", "--model", "opus"];
    expect(expandDreamCommand(args)).toBe(args);
  });

  test("creates a new MemFS agent and sends the dream prompt", () => {
    const [flag, prompt, ...rest] = expandDreamCommand([
      "dream",
      "trajectories",
      "--model",
      "opus",
    ]);
    expect(flag).toBe("-p");
    expect(rest).toEqual([
      "--new-agent",
      "--memfs",
      "--base-tools",
      "none",
      "--yolo",
      "--model",
      "opus",
    ]);
    expect(prompt).toContain(`"corpus": "${resolve("trajectories")}"`);
    expect(prompt).not.toContain("{{corpus}}");
    expect(prompt).toContain("Call the Workflow tool with `wait: true`");
    expect(prompt).toContain("worktree add");
  });

  test("--dynamic with --budget-usd adds the budget and spend limit", () => {
    const [, prompt, ...rest] = expandDreamCommand([
      "dream",
      "trajectories",
      "--dynamic",
      "--budget-usd",
      "250",
      "--model",
      "opus",
    ]);
    expect(rest.slice(-2)).toEqual(["--model", "opus"]);
    expect(rest).not.toContain("--dynamic");
    expect(prompt).toContain(resolve("trajectories"));
    expect(prompt).toContain("Your budget is $250 (USD)");
    expect(prompt).toContain("`wrap_up` (at 85% of budget)");
    expect(prompt).toContain(
      "lightest structure that covers every file cleanly",
    );
    expect(prompt).toContain("maxCostUsd");
    expect(prompt).not.toContain("worktree add");
    expect(prompt).not.toMatch(/\{\{\w+\}\}/);
    expect(process.env.LETTA_RUN_MAX_COST_USD).toBe("250");
    expect(prompt).toContain(String(process.env.LETTA_RUN_SPEND_FILE));
  });

  test("--dynamic without --budget-usd runs with no budget", () => {
    const [, prompt, ...rest] = expandDreamCommand([
      "dream",
      "trajectories",
      "--dynamic",
      "--model",
      "opus",
    ]);
    expect(rest.slice(-2)).toEqual(["--model", "opus"]);
    expect(prompt).toContain(
      "lightest structure that covers every file cleanly",
    );
    expect(prompt).not.toMatch(/budget|maxCostUsd|wrap_up/i);
    expect(prompt).not.toMatch(/\{\{\w+\}\}/);
    expect(prompt).not.toMatch(/\n\n$/);
    expect(process.env.LETTA_RUN_MAX_COST_USD).toBeUndefined();
    expect(process.env.LETTA_RUN_SPEND_FILE).toBeUndefined();
  });

  test.each([["0"], ["-5"], ["abc"], ["Infinity"], [""]])(
    "rejects --budget-usd %p",
    (value) => {
      const exit = spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(() =>
          expandDreamCommand([
            "dream",
            "trajectories",
            "--dynamic",
            `--budget-usd=${value}`,
          ]),
        ).toThrow("exit");
        expect(exit).toHaveBeenCalledWith(1);
        expect(process.env.LETTA_RUN_MAX_COST_USD).toBeUndefined();
      } finally {
        exit.mockRestore();
        error.mockRestore();
      }
    },
  );

  test("takes --reasoning-effort for the new agent instead of passing it on", () => {
    delete process.env.LETTA_DREAM_REASONING_EFFORT;
    const [, , ...rest] = expandDreamCommand([
      "dream",
      "trajectories",
      "--reasoning-effort",
      "xhigh",
      "--model",
      "qwen",
    ]);
    expect(rest).not.toContain("--reasoning-effort");
    expect(rest.slice(-2)).toEqual(["--model", "qwen"]);
    expect(String(process.env.LETTA_DREAM_REASONING_EFFORT)).toBe("xhigh");
    delete process.env.LETTA_DREAM_REASONING_EFFORT;
  });
});
