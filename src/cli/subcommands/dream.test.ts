import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandDreamCommand } from "@/cli/subcommands/dream";

describe("expandDreamCommand", () => {
  let previousLockWorkerEffort: string | undefined;

  beforeEach(() => {
    previousLockWorkerEffort = process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
    delete process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
  });

  afterEach(() => {
    delete process.env.LETTA_RUN_MAX_COST_USD;
    delete process.env.LETTA_RUN_SPEND_FILE;
    delete process.env.LETTA_WORKFLOW_ALLOWED_MODELS;
    delete process.env.LETTA_WORKFLOW_DEFAULT_TOOLS;
    if (previousLockWorkerEffort === undefined) {
      delete process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
    } else {
      process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT = previousLockWorkerEffort;
    }
  });

  test("locks workflow workers to the dream model unless --allowed-worker-models is set", () => {
    const args = expandDreamCommand(["dream", "t", "--model", "opus"]);
    expect(process.env.LETTA_WORKFLOW_ALLOWED_MODELS).toBe("");
    expect(process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT).toBeUndefined();
    expect(process.env.LETTA_WORKFLOW_DEFAULT_TOOLS).toBe(
      "Bash,Read,Write,Edit",
    );
    expect(args.slice(-2)).toEqual(["--model", "opus"]);
    const custom = expandDreamCommand([
      "dream",
      "t",
      "--allowed-worker-models",
      "opus,deepseek-v4.1-flash",
      "--model",
      "opus",
      "--worker-tools=Read,Write",
    ]);
    expect(process.env.LETTA_WORKFLOW_ALLOWED_MODELS).toBe(
      "opus,deepseek-v4.1-flash",
    );
    expect(custom).not.toContain("--allowed-worker-models");
    expect(custom).not.toContain("--worker-tools=Read,Write");
    expect(process.env.LETTA_WORKFLOW_DEFAULT_TOOLS).toBe("Read,Write");
    expandDreamCommand(["dream", "t", "--allowed-worker-models=flash"]);
    expect(process.env.LETTA_WORKFLOW_ALLOWED_MODELS).toBe("flash");
  });

  test("consumes --lock-worker-effort and enables the Workflow effort lock", () => {
    const args = expandDreamCommand([
      "dream",
      "t",
      "--lock-worker-effort",
      "--model",
      "opus",
    ]);
    expect(args).not.toContain("--lock-worker-effort");
    expect(args.slice(-2)).toEqual(["--model", "opus"]);
    expect(process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT).toBe("1");
  });

  test("preserves the Workflow effort lock set in the environment", () => {
    process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT = "1";
    expandDreamCommand(["dream", "t"]);
    expect(process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT).toBe("1");
  });

  test.each([
    [["--lock-worker-effort=false"]],
    [["--lock-worker-effort", "false"]],
    [["--lock-worker-effort="]],
  ])("rejects a value in %p", (options) => {
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => expandDreamCommand(["dream", "t", ...options])).toThrow(
        "exit",
      );
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("--lock-worker-effort does not take a value"),
      );
      expect(process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT).toBeUndefined();
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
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

  describe("--prompt-file", () => {
    let path: string;
    let directory: string;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "letta-dream-test-"));
      path = join(directory, "custom prompt.md");
    });

    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
    });

    test("passes file contents and headless options without a trajectories directory", () => {
      writeFileSync(path, "Custom prompt\n");
      expect(
        expandDreamCommand([
          "dream",
          "--prompt-file",
          path,
          "--model",
          "opus",
          "--",
          "--prompt-file=literal",
        ]),
      ).toEqual([
        "-p",
        "Custom prompt\n",
        "--new-agent",
        "--memfs",
        "--base-tools",
        "none",
        "--yolo",
        "--model",
        "opus",
        "--",
        "--prompt-file=literal",
      ]);
    });

    test("resolves the corpus for an inline prompt-file option", () => {
      const corpus = "trajectories-$&";
      writeFileSync(path, "{{corpus}}");
      expect(
        expandDreamCommand(["dream", corpus, `--prompt-file=${path}`])[1],
      ).toBe(resolve(corpus));
    });

    test.each(["{{budget}} {{spendFile}}", "{{budget}}", "{{spendFile}}"])(
      "uses inline budget placeholders %s",
      (template) => {
        writeFileSync(path, template);
        const [, prompt] = expandDreamCommand([
          "dream",
          "--prompt-file",
          path,
          "--budget-usd",
          "250",
        ]);
        const spendFile = process.env.LETTA_RUN_SPEND_FILE;
        expect(process.env.LETTA_RUN_MAX_COST_USD).toBe("250");
        expect(spendFile).toBeTruthy();
        expect(prompt).toBe(
          template
            .replaceAll("{{budget}}", "250")
            .replaceAll("{{spendFile}}", String(spendFile)),
        );
      },
    );

    test("appends the default budget instructions without inline placeholders", () => {
      writeFileSync(path, "Custom prompt");
      const [, prompt] = expandDreamCommand([
        "dream",
        "--prompt-file",
        path,
        "--budget-usd",
        "250",
      ]);
      expect(prompt).toStartWith("Custom prompt\n");
      expect(prompt).toContain("$250");
      expect(prompt).toContain(String(process.env.LETTA_RUN_SPEND_FILE));
      expect(prompt).not.toMatch(/\{\{\w+\}\}/);
    });

    test.each([
      ["missing file", undefined, "Cannot read prompt file"],
      ["blank file", " \n", "Prompt file is empty"],
      [
        "corpus without directory",
        "{{corpus}}",
        "A trajectories directory is required",
      ],
      ["empty option", "", "--prompt-file needs a path"],
      ["missing option value", "", "--prompt-file needs a path"],
    ])("rejects %s", (scenario, contents, message) => {
      const options =
        scenario === "empty option"
          ? ["--prompt-file="]
          : scenario === "missing option value"
            ? ["--prompt-file"]
            : ["--prompt-file", path];
      if (contents !== undefined) writeFileSync(path, contents);
      const exit = spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(() => expandDreamCommand(["dream", ...options])).toThrow("exit");
        expect(exit).toHaveBeenCalledWith(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
      } finally {
        exit.mockRestore();
        error.mockRestore();
      }
    });
  });
});
