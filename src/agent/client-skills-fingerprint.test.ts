import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillDeltaReminder } from "@/test-utils/skill-delta-reminder";
import {
  buildClientSkillsPayload,
  buildClientSkillsUpdateReminder,
} from "./client-skills";
import { discoverSkills } from "./skills";

const alpha = { name: "alpha", description: "A", location: "/alpha" };
const bravo = { name: "bravo", description: "B", location: "/bravo" };

describe("client skill fingerprints", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("payload carries mtime+size fingerprints that change with content", async () => {
    const project = await mkdtemp(join(tmpdir(), "client-skills-fingerprint-"));
    tempDirs.push(project);
    const skillsRoot = join(project, ".skills");
    const skillDir = join(skillsRoot, "alpha");
    const skillPath = join(skillDir, "SKILL.md");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      skillPath,
      ["---", "name: alpha", "description: Alpha", "---", "", "v1"].join("\n"),
    );

    const options = {
      workingDirectory: project,
      skillsDirectory: skillsRoot,
      skillSources: ["project" as const],
      discoverSkillsFn: discoverSkills,
    };
    const first = await buildClientSkillsPayload(options);
    expect(first.skillFingerprints.alpha).toBeString();

    await writeFile(
      skillPath,
      ["---", "name: alpha", "description: Alpha", "---", "", "v2-longer"].join(
        "\n",
      ),
    );
    const second = await buildClientSkillsPayload(options);

    expect(second.skillFingerprints.alpha).toBeString();
    expect(second.skillFingerprints.alpha).not.toBe(
      first.skillFingerprints.alpha,
    );
  });

  test("a content-only change shows up as an updated skill", () => {
    const reminder = buildClientSkillsUpdateReminder(
      [alpha],
      [alpha],
      { alpha: "1000:10" },
      { alpha: "2000:20" },
    );

    expect(parseSkillDeltaReminder(reminder)?.updated).toEqual(["alpha"]);
  });

  test("unchanged fingerprints produce no reminder", () => {
    expect(
      buildClientSkillsUpdateReminder(
        [alpha],
        [alpha],
        { alpha: "1000:10" },
        { alpha: "1000:10" },
      ),
    ).toBeNull();
  });

  test("description changes still produce a reminder", () => {
    const reminder = buildClientSkillsUpdateReminder(
      [alpha],
      [{ ...alpha, description: "A2" }],
      { alpha: "1000:10" },
      { alpha: "1000:10" },
    );

    expect(parseSkillDeltaReminder(reminder)?.updated).toEqual(["alpha"]);
  });

  test("missing previous fingerprints do not count as a change", () => {
    expect(
      buildClientSkillsUpdateReminder(
        [alpha, bravo],
        [alpha, bravo],
        {},
        { alpha: "1000:10", bravo: "2000:20" },
      ),
    ).toBeNull();
  });
});
