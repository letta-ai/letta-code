import {
  type ForwardedSkillFile,
  isForwardedSkillFiles,
  SUBAGENT_FORWARDED_SKILLS_ENV,
} from "@/utils/forwarded-skill-files";

export async function readHeadlessPrompt(
  positionalPrompt: string,
  bidirectional: boolean,
  subagent: boolean,
): Promise<{ prompt: string; forwardedSkills?: ForwardedSkillFile[] }> {
  const readForwardedSkills =
    subagent && process.env[SUBAGENT_FORWARDED_SKILLS_ENV] === "1";
  delete process.env[SUBAGENT_FORWARDED_SKILLS_ENV];
  if (positionalPrompt || bidirectional || process.stdin.isTTY)
    return { prompt: positionalPrompt };

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const prompt = Buffer.concat(chunks).toString("utf-8").trim();
  if (!readForwardedSkills) return { prompt };
  const input = JSON.parse(prompt);
  if (
    typeof input?.prompt !== "string" ||
    !isForwardedSkillFiles(input.forwarded_skills)
  ) {
    throw new Error("Invalid forwarded skill files");
  }
  return {
    prompt: input.prompt.trim(),
    forwardedSkills: input.forwarded_skills,
  };
}
