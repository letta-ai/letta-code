import { describe, expect, test } from "bun:test";
import {
  assertWorkflowModelAllowed,
  resolveWorkflowModelAllowlist,
} from "./model-allowlist.ts";

const CATALOG: Record<string, string> = {
  "opus-5.5-1m-max": "anthropic/claude-opus-5-5",
  "anthropic/claude-opus-5-5": "anthropic/claude-opus-5-5",
  "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
};

function resolveModel(id: string): string | null {
  return CATALOG[id] ?? (id.includes("/") ? id : null);
}

const orchestrator = async () => "anthropic/claude-opus-5-5";

describe("workflow worker model allowlist", () => {
  test("is unrestricted when no allowlist is configured", async () => {
    const allowed = await resolveWorkflowModelAllowlist(
      undefined,
      orchestrator,
      resolveModel,
    );
    expect(allowed).toBeUndefined();
    expect(() =>
      assertWorkflowModelAllowed("deepseek/deepseek-v4.1-flash", allowed),
    ).not.toThrow();
  });

  test("an empty allowlist locks workers to the orchestrator model", async () => {
    const allowed = await resolveWorkflowModelAllowlist(
      "",
      orchestrator,
      resolveModel,
    );
    expect(allowed).toEqual(["anthropic/claude-opus-5-5"]);
    expect(() =>
      assertWorkflowModelAllowed(
        "anthropic/claude-opus-5-5",
        allowed,
        "opus-5.5-1m-max",
      ),
    ).not.toThrow();
    expect(() =>
      assertWorkflowModelAllowed(
        "deepseek/deepseek-v4.1-flash",
        allowed,
        "deepseek-v4.1-flash",
      ),
    ).toThrow(
      'Worker model "deepseek-v4.1-flash (deepseek/deepseek-v4.1-flash)" is not allowed. Allowed worker models: anthropic/claude-opus-5-5.',
    );
  });

  test("explicit entries match by catalog ID or handle and exclude the orchestrator unless listed", async () => {
    const workerOnly = await resolveWorkflowModelAllowlist(
      " deepseek-v4.1-flash ,lc-openrouter/qwen/qwen4-max",
      orchestrator,
      resolveModel,
    );
    expect(workerOnly).toEqual([
      "deepseek/deepseek-v4.1-flash",
      "lc-openrouter/qwen/qwen4-max",
    ]);
    expect(() =>
      assertWorkflowModelAllowed("deepseek/deepseek-v4.1-flash", workerOnly),
    ).not.toThrow();
    expect(() =>
      assertWorkflowModelAllowed("anthropic/claude-opus-5-5", workerOnly),
    ).toThrow("is not allowed");
    const both = await resolveWorkflowModelAllowlist(
      "anthropic/claude-opus-5-5,deepseek-v4.1-flash",
      orchestrator,
      resolveModel,
    );
    expect(() =>
      assertWorkflowModelAllowed("anthropic/claude-opus-5-5", both),
    ).not.toThrow();
    await expect(
      resolveWorkflowModelAllowlist("nope", orchestrator, resolveModel),
    ).rejects.toThrow('Unknown allowed worker model "nope"');
  });
});
