import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { expandDreamCommand } from "@/cli/subcommands/dream";

describe("expandDreamCommand", () => {
  afterEach(() => {
    delete process.env.LETTA_RUN_MAX_COST_USD;
    delete process.env.LETTA_RUN_SPEND_FILE;
  });

  test("--budget-usd adds the budget and spend limit", () => {
    const [, prompt, ...rest] = expandDreamCommand([
      "dream",
      "trajectories",
      "--budget-usd",
      "250",
      "--model",
      "opus",
    ]);
    expect(rest.slice(-2)).toEqual(["--model", "opus"]);
    expect(rest).not.toContain("--budget-usd");
    expect(prompt).toContain(resolve("trajectories"));
    expect(prompt).toContain("Your budget is $250 (USD)");
    expect(prompt).toContain("`wrap_up` (at 85% of budget)");
    expect(prompt).toContain(
      "lightest structure that covers every file cleanly",
    );
    expect(prompt).toContain("maxCostUsd");
    expect(prompt).not.toMatch(/\{\{\w+\}\}/);
    expect(process.env.LETTA_RUN_MAX_COST_USD).toBe("250");
    expect(prompt).toContain(String(process.env.LETTA_RUN_SPEND_FILE));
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
});
