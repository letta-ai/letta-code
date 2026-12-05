import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testSetBackend, getBackend } from "@/backend";
import * as serverUrl from "@/backend/api/server-url";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { removeTestDir } from "@/test-utils/test-fs";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import {
  buildClientSkillsPayload,
  invalidateClientSkillsPayloadCache,
} from "./client-skills";
import { getRepositoryMountDir } from "./memory-git";

const AGENT_ID = "agent-shared-skills-test";

let tempHome = "";
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let restoreAmbientEnv: (() => void) | undefined;

beforeEach(async () => {
  restoreAmbientEnv = isolateAmbientLettaTestEnv();
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  tempHome = await mkdtemp(join(tmpdir(), "letta-shared-skills-"));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  invalidateClientSkillsPayloadCache();
});

afterEach(async () => {
  invalidateClientSkillsPayloadCache();
  restoreAmbientEnv?.();
  restoreAmbientEnv = undefined;
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = originalUserProfile;
  }
  await removeTestDir(tempHome);
});

async function createSkill(
  skillsRoot: string,
  id: string,
  description: string,
): Promise<string> {
  const skillDirectory = join(skillsRoot, id);
  const skillPath = join(skillDirectory, "SKILL.md");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    skillPath,
    [
      "---",
      `name: ${id}`,
      `description: ${description}`,
      "---",
      "",
      `# ${id}`,
    ].join("\n"),
  );
  return skillPath;
}

function sharedSkillsRoot(repositoryName: string): string {
  return join(getRepositoryMountDir(AGENT_ID, repositoryName), "skills");
}

function projectDirectory(): string {
  return join(tempHome, "project");
}

function buildOptions(
  attachedRepositories: ReadonlyArray<{ id: string; name: string }>,
) {
  const project = projectDirectory();
  return {
    agentId: AGENT_ID,
    workingDirectory: project,
    skillsDirectory: join(project, ".skills"),
    skillSources: ["project" as const],
    attachedRepositories,
  };
}

test("ignores a detached repository whose checkout remains on disk", async () => {
  await createSkill(
    sharedSkillsRoot("detached-repository"),
    "stale-shared-skill",
    "Must not load",
  );

  const result = await buildClientSkillsPayload(buildOptions([]));

  expect(result.clientSkills.map((skill) => skill.name)).not.toContain(
    "stale-shared-skill",
  );
});

test("does not load attached shared skills for local agents", async () => {
  const localAgentId = "agent-local-shared-skills-test";
  const localMount = join(
    tempHome,
    ".letta",
    "agents",
    localAgentId,
    "shared-team",
    "skills",
  );
  await createSkill(localMount, "cloud-only-shared", "Cloud-only skill");

  const result = await buildClientSkillsPayload({
    ...buildOptions([{ id: "repo-1", name: "shared-team" }]),
    agentId: localAgentId,
  });

  expect(result.clientSkills.map((skill) => skill.name)).not.toContain(
    "cloud-only-shared",
  );
});

test("rejects unsafe attached repository names before resolving a mount", async () => {
  const result = await buildClientSkillsPayload(
    buildOptions([{ id: "repo-unsafe", name: "../outside" }]),
  );

  expect(result.clientSkills).toEqual([]);
  expect(result.errors).toContainEqual({
    path: "shared-memory:../outside",
    message:
      "repository name can only contain letters, numbers, dots, underscores, and hyphens",
  });
});

test("does not contact the cloud when the backend disables remote MemFS", async () => {
  const originalBackend = getBackend();
  const serverUrlSpy = spyOn(serverUrl, "getServerUrl").mockReturnValue(
    "https://api.letta.com",
  );
  const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected network request"),
  );
  try {
    __testSetBackend(new FakeHeadlessBackend(AGENT_ID));
    const { attachedRepositories: _attachedRepositories, ...options } =
      buildOptions([]);
    const result = await buildClientSkillsPayload(options);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  } finally {
    __testSetBackend(originalBackend);
    fetchSpy.mockRestore();
    serverUrlSpy.mockRestore();
  }
});
