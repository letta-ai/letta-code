import { afterAll, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageCreateParams } from "@letta-ai/letta-client/resources/conversations/messages";
import type { Backend } from "@/backend";
import { prepareToolExecutionContextForSpecificTools } from "@/tools/manager";

const realRootsModule = { ...(await import("@/utils/cloud-repository-roots")) };
afterAll(() => {
  mock.restore();
  mock.module("@/utils/cloud-repository-roots", () => realRootsModule);
});

test("each late cloud checkout sends one skill update on the next turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "letta-cloud-skills-"));
  const repos = ["first", "second"];
  mock.module("@/utils/cloud-repository-roots", () => ({
    ...realRootsModule,
    cloudRepositoryRoots: (names?: readonly string[]) =>
      names?.map((name) => join(scratch, name)) ?? [],
  }));
  const { sendMessageStreamWithBackend } = await import("./message");
  const requests: MessageCreateParams[] = [];
  const backend = {
    createConversationMessageStream: async (
      _conversationId: string,
      body: MessageCreateParams,
    ) => {
      requests.push(body);
      return { async *[Symbol.asyncIterator]() {} };
    },
  } as unknown as Backend;

  try {
    const preparedToolContext =
      await prepareToolExecutionContextForSpecificTools([], {
        runtimeContext: {
          workingDirectory: scratch,
          executionSettings: {
            allowed_tools: [],
            disallowed_tools: [],
            disable_memory_guard: false,
            cloud_skill_repositories: repos,
          },
        },
      });
    const conversationId = `conv-${crypto.randomUUID()}`;
    const sendTurn = () =>
      sendMessageStreamWithBackend(
        backend,
        conversationId,
        [{ type: "message", role: "user", content: "Hello" }],
        { skillSources: ["project"], preparedToolContext },
      );
    await sendTurn();
    for (const repo of repos) {
      const skill = join(scratch, repo, ".agents", "skills", `${repo}-skill`);
      await mkdir(skill, { recursive: true });
      await writeFile(
        join(skill, "SKILL.md"),
        `---\nname: ${repo}-skill\ndescription: Skill from ${repo} checkout\n---\nSkill body\n`,
      );
      await sendTurn();
      await sendTurn();
    }

    expect(requests.map(({ messages }) => messages?.length)).toEqual([
      1, 2, 1, 2, 1,
    ]);
    expect(JSON.stringify(requests[1]?.messages?.[1])).toContain(
      "Skill from first checkout",
    );
    expect(JSON.stringify(requests[3]?.messages?.[1])).toContain(
      "Skill from second checkout",
    );
    expect(requests.map(({ client_skills }) => client_skills)).toEqual([
      [],
      [],
      [],
      [],
      [],
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
