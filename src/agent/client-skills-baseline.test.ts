import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { Backend } from "@/backend";
import { notifyConversationCompacted } from "@/backend/compaction-events";
import { parseSkillDeltaReminder } from "@/test-utils/skill-delta-reminder";
import { prepareToolExecutionContextForSpecificTools } from "@/tools/manager";
import {
  inheritForkClientSkillsBaseline,
  planClientSkillsRequest,
  resetClientSkillsBaselinesForTests,
} from "./client-skills-baseline";
import { configureClientSkillsBaselineStoreForTests } from "./client-skills-baseline-store";
import { sendMessageStreamWithBackend } from "./message";
import { getAllSubagentConfigs } from "./subagents";

const alpha = { name: "alpha", description: "A", location: "/alpha" };
const bravo = { name: "bravo", description: "B", location: "/bravo" };

describe("client_skills baseline persistence", () => {
  const backendIds = new WeakMap<object, string>();
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "client-skills-baseline-"));
    configureClientSkillsBaselineStoreForTests({
      rootDir: root,
      identify: (backend) => backendIds.get(backend) ?? null,
    });
  });

  afterEach(() => {
    configureClientSkillsBaselineStoreForTests(undefined);
    resetClientSkillsBaselinesForTests();
    rmSync(root, { recursive: true, force: true });
  });

  function backendFor(identity: string): Backend {
    const backend = {} as Backend;
    backendIds.set(backend, identity);
    return backend;
  }

  test("a fork keeps the parent's advertised skills across a listener restart and reports its own updates", () => {
    const parent = { conversationId: "default", agentId: "agent-parent" };
    const fork = { conversationId: "conv-fork", agentId: "agent-parent" };
    const before = backendFor("srv");
    planClientSkillsRequest(before, parent, [alpha]).accept();
    inheritForkClientSkillsBaseline(before, parent, fork);

    resetClientSkillsBaselinesForTests();
    const after = backendFor("srv");
    const firstForkTurn = planClientSkillsRequest(after, fork, [alpha, bravo]);
    expect(firstForkTurn.clientSkills).toEqual([alpha]);
    expect(parseSkillDeltaReminder(firstForkTurn.reminder)?.added).toEqual([
      "bravo",
    ]);
    firstForkTurn.accept();

    expect(planClientSkillsRequest(after, parent, [alpha]).reminder).toBeNull();
    expect(
      planClientSkillsRequest(after, fork, [alpha, bravo]).reminder,
    ).toBeNull();
    notifyConversationCompacted({ backend: after, ...fork });
    expect(planClientSkillsRequest(after, fork, [bravo]).clientSkills).toEqual([
      bravo,
    ]);
    expect(
      planClientSkillsRequest(after, parent, [alpha]).clientSkills,
    ).toEqual([alpha]);
  });

  test("an unaccepted plan after a restart does not consume the delta", () => {
    const scope = { conversationId: "conv-reject" };
    planClientSkillsRequest(backendFor("srv"), scope, [alpha]).accept();
    resetClientSkillsBaselinesForTests();
    planClientSkillsRequest(backendFor("srv"), scope, [alpha, bravo]);
    resetClientSkillsBaselinesForTests();
    const retry = planClientSkillsRequest(backendFor("srv"), scope, [
      alpha,
      bravo,
    ]);
    expect(parseSkillDeltaReminder(retry.reminder)?.added).toEqual(["bravo"]);
  });

  test("an upgrade that only moves the install directory does not re-announce skills", () => {
    const scope = { conversationId: "conv-upgrade" };
    const installed = (version: string, description = "Use when it's needed") =>
      ["alpha", "bravo"].map((name) => ({
        name,
        description,
        location: `/runtimes/${version}/skills/${name}/SKILL.md`,
      }));
    planClientSkillsRequest(
      backendFor("srv"),
      scope,
      installed("1.0.0"),
    ).accept();

    resetClientSkillsBaselinesForTests();
    const upgraded = planClientSkillsRequest(
      backendFor("srv"),
      scope,
      installed("1.0.1"),
    );
    expect(upgraded.reminder).toBeNull();
    upgraded.accept();

    const edited = planClientSkillsRequest(
      backendFor("srv"),
      scope,
      installed("1.0.1", "Use when it isn't needed"),
    );
    expect(parseSkillDeltaReminder(edited.reminder)?.updated).toEqual([
      "alpha",
      "bravo",
    ]);
  });

  test("corrupt data falls back to a fresh baseline", () => {
    const scope = { conversationId: "conv-corrupt" };
    planClientSkillsRequest(backendFor("srv"), scope, [alpha]).accept();
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files).toHaveLength(1);
    writeFileSync(files[0] as string, "{not json");

    resetClientSkillsBaselinesForTests();
    const plan = planClientSkillsRequest(backendFor("srv"), scope, [bravo]);
    expect(plan.clientSkills).toEqual([bravo]);
    expect(plan.reminder).toBeNull();
    plan.accept();
    resetClientSkillsBaselinesForTests();
    const next = planClientSkillsRequest(backendFor("srv"), scope, [bravo]);
    expect(next.clientSkills).toEqual([bravo]);
  });

  test("different backend identities do not share a baseline", () => {
    const scope = { conversationId: "conv-shared-id" };
    planClientSkillsRequest(backendFor("https://a.example"), scope, [
      alpha,
    ]).accept();
    resetClientSkillsBaselinesForTests();
    const other = planClientSkillsRequest(
      backendFor("https://b.example"),
      scope,
      [bravo],
    );
    expect(other.clientSkills).toEqual([bravo]);
    expect(other.reminder).toBeNull();
  });

  test("skills are advertised only to requests whose toolset can load them", async () => {
    const skillsDirectory = join(root, "skills");
    mkdirSync(join(skillsDirectory, "alpha"), { recursive: true });
    writeFileSync(
      join(skillsDirectory, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: A\n---\nBody\n",
    );
    const backend = backendFor("srv");
    const requests: Array<{ client_skills: unknown[]; messages: unknown[] }> =
      [];
    backend.createConversationMessageStream = async (_id, body) => {
      requests.push(body as unknown as (typeof requests)[number]);
      return {
        async *[Symbol.asyncIterator]() {},
      } as unknown as Stream<LettaStreamingResponse>;
    };
    const send = async (clientToolAllowlist: string[]) => {
      const preparedToolContext =
        await prepareToolExecutionContextForSpecificTools(
          ["Read", "Bash", "Skill"],
          { clientToolAllowlist, runtimeContext: { skillsDirectory } },
        );
      await sendMessageStreamWithBackend(
        backend,
        "conv-toolset",
        [{ role: "user", content: "Continue." }],
        {
          workingDirectory: root,
          skillSources: ["project"],
          preparedToolContext,
        },
      );
      const request = requests.at(-1);
      return {
        skills: request?.client_skills.map(
          (skill) => (skill as { name: string }).name,
        ),
        messages: request?.messages.length,
      };
    };
    const generalPurpose = (await getAllSubagentConfigs(root))[
      "general-purpose"
    ]?.allowedTools as string[];
    const advertised = { skills: ["alpha"], messages: 1 };

    expect(await send(["Read", "Bash"])).toEqual({ skills: [], messages: 1 });
    expect(await send(generalPurpose)).toEqual(advertised);
    expect(await send(["Read", "Bash"])).toEqual({ skills: [], messages: 1 });
    expect(await send(generalPurpose)).toEqual(advertised);
  });
});
