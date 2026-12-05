import { type Dirent, existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AttachedAgentRepository } from "@/agent/attached-repositories";
import { getCloudProjectSkillDirectories } from "@/agent/client-skills";
import {
  getCurrentAgentId,
  getSkillSources,
  getSkillsDirectory,
} from "@/agent/context";
import { resolveScopedMemoryDir } from "@/agent/memory-filesystem";
import {
  discoverSharedMemorySkills,
  resolveSharedMemorySkillsContext,
} from "@/agent/shared-memory-skills";
import {
  discoverSkills,
  getAgentSkillsDir,
  getBundledSkills,
  getFrontmatterBoolean,
  getGlobalSkillsDir,
  isSkillAvailableForAgent,
  PROJECT_SKILLS_DIR,
  SKILLS_DIR,
} from "@/agent/skills";
import { SKILL_CONTENT_TAG } from "@/constants";
import {
  getCurrentWorkingDirectory,
  getRuntimeContext,
} from "@/runtime-context";
import { parseFrontmatter } from "@/utils/frontmatter";
import {
  queueSkillContent,
  type SkillContentScope,
} from "./skill-content-registry";
import { validateRequiredParams } from "./validation.js";

interface SkillArgs {
  skill: string;
  toolCallId?: string;
  parentScope?: { agentId: string; conversationId: string };
}

interface SkillResult {
  message: string;
}

export interface ReadSkillContentOptions {
  attachedRepositories?: readonly AttachedAgentRepository[];
}

async function readSkillFromRoot(
  skillsRoot: string,
  skillId: string,
): Promise<{ content: string; path: string } | null> {
  const discovery = await discoverSkills(skillsRoot, undefined, {
    sources: ["project"],
    skipBundled: true,
  });
  const discoveredSkill = discovery.skills.find(
    (candidate) => candidate.id === skillId,
  );
  if (!discoveredSkill) {
    return null;
  }

  try {
    const content = await readFile(discoveredSkill.path, "utf-8");
    return { content, path: discoveredSkill.path };
  } catch {
    return null;
  }
}

function getMemorySkillsDirs(agentId?: string): string[] {
  const dirs = new Set<string>();

  const scopedMemoryDir = resolveScopedMemoryDir({ agentId });
  if (
    scopedMemoryDir &&
    scopedMemoryDir.trim().length > 0 &&
    existsSync(scopedMemoryDir)
  ) {
    dirs.add(join(scopedMemoryDir.trim(), "skills"));
  } else {
    const fallbackMemoryDir = (
      process.env.LETTA_MEMORY_DIR ||
      process.env.MEMORY_DIR ||
      ""
    ).trim();
    if (fallbackMemoryDir) {
      dirs.add(join(fallbackMemoryDir, "skills"));
    }
  }

  return Array.from(dirs);
}

const MAX_LISTED_SKILL_RESOURCES = 200;

interface SkillResources {
  paths: string[];
  truncated: boolean;
}

function listSkillResources(skillMdPath: string): SkillResources {
  const skillDir = dirname(skillMdPath);
  const paths: string[] = [];
  let truncated = false;

  function walk(directory: string, relativeDirectory: string): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      if (relativePath.toUpperCase() === "SKILL.MD") {
        continue;
      }
      if (paths.length >= MAX_LISTED_SKILL_RESOURCES) {
        truncated = true;
        return;
      }
      if (entry.isDirectory()) {
        walk(join(directory, entry.name), relativePath);
        if (truncated) {
          return;
        }
      } else if (entry.isFile()) {
        paths.push(relativePath);
      }
    }
  }

  walk(skillDir, "");
  return { paths, truncated };
}

export async function readSkillContent(
  skillId: string,
  skillsDir: string,
  agentId?: string,
  options: ReadSkillContentOptions = {},
): Promise<{ content: string; path: string }> {
  const projectSkillsDirs = new Set<string>([
    join(getCurrentWorkingDirectory(), PROJECT_SKILLS_DIR),
    skillsDir,
    ...(getSkillSources().includes("project")
      ? getCloudProjectSkillDirectories().reverse()
      : []),
  ]);
  for (const projectSkillsDir of projectSkillsDirs) {
    const result = await readSkillFromRoot(projectSkillsDir, skillId);
    if (result) {
      return result;
    }
  }

  if (agentId) {
    const result = await readSkillFromRoot(getAgentSkillsDir(agentId), skillId);
    if (result) {
      return result;
    }
  }

  for (const memorySkillsDir of getMemorySkillsDirs(agentId)) {
    const result = await readSkillFromRoot(memorySkillsDir, skillId);
    if (result) {
      return result;
    }
  }

  const sharedMemoryContext = await resolveSharedMemorySkillsContext({
    agentId,
    skillSources: getSkillSources(),
    attachedRepositories: options.attachedRepositories,
  });
  const sharedMemoryDiscovery = await discoverSharedMemorySkills(
    sharedMemoryContext.skillsDirs,
  );
  const sharedSkill = sharedMemoryDiscovery.skills.find(
    (candidate) => candidate.id === skillId,
  );
  if (sharedSkill) {
    try {
      const content = await readFile(sharedSkill.path, "utf-8");
      return { content, path: sharedSkill.path };
    } catch {}
  }

  const globalResult = await readSkillFromRoot(getGlobalSkillsDir(), skillId);
  if (globalResult) {
    return globalResult;
  }

  const bundledSkills = await getBundledSkills();
  const bundledSkill = bundledSkills.find((s) => s.id === skillId);
  if (bundledSkill?.path && isSkillAvailableForAgent(bundledSkill, agentId)) {
    try {
      const path = bundledSkill.path;
      const content = await readFile(path, "utf-8");
      return { content, path };
    } catch {}
  }

  try {
    const bundledSkillsDir = join(process.cwd(), "skills", "skills");
    const bundledSkillPath = join(bundledSkillsDir, skillId, "SKILL.md");
    const content = await readFile(bundledSkillPath, "utf-8");
    return { content, path: bundledSkillPath };
  } catch {
    throw new Error(
      `Skill "${skillId}" not found. Check that the skill name is correct and that it appears in the available skills list.`,
    );
  }
}

export async function getResolvedSkillsDir(): Promise<string> {
  const skillsDir = getSkillsDirectory();

  if (skillsDir) {
    return skillsDir;
  }

  return join(getCurrentWorkingDirectory(), SKILLS_DIR);
}

function getResolvedAgentId(args: SkillArgs): string | undefined {
  if (args.parentScope?.agentId) {
    return args.parentScope.agentId;
  }

  try {
    return getCurrentAgentId();
  } catch {
    return undefined;
  }
}

function getSkillContentScope(args: SkillArgs): SkillContentScope | undefined {
  if (args.parentScope) {
    return args.parentScope;
  }
  const runtimeContext = getRuntimeContext();
  if (!runtimeContext?.agentId && !runtimeContext?.conversationId) {
    return undefined;
  }
  return {
    agentId: runtimeContext.agentId ?? null,
    conversationId: runtimeContext.conversationId ?? null,
  };
}

export interface RenderSkillContentOptions {
  allowDisabledModelInvocation?: boolean;
}

function prepareSkillContent(
  skillName: string,
  skillContent: string,
  skillPath: string,
  options: RenderSkillContentOptions = {},
): { content: string; footer: string } {
  const { frontmatter } = parseFrontmatter(skillContent);
  if (
    !options.allowDisabledModelInvocation &&
    getFrontmatterBoolean(frontmatter, "disable-model-invocation") === true
  ) {
    throw new Error(
      `Skill "${skillName}" is marked disable-model-invocation and can only be invoked directly by the user.`,
    );
  }

  const skillDir = dirname(skillPath);
  const withSkillDir = skillContent
    .replace(/<SKILL_DIR>/g, skillDir)
    .replace(/\$\{CLAUDE_SKILL_DIR\}/g, skillDir);
  const resources = listSkillResources(skillPath);
  const resourceLines = resources.paths.map(
    (resourcePath) => `  <file>${escapeXmlText(resourcePath)}</file>`,
  );
  if (resources.truncated) {
    resourceLines.push("  <truncated>true</truncated>");
  }
  const resourcesSection =
    resourceLines.length > 0
      ? `\n\n<skill_resources>\n${resourceLines.join("\n")}\n</skill_resources>`
      : "";

  return {
    content: withSkillDir,
    footer: `\n\nSkill directory: ${skillDir}\nRelative paths in this skill are relative to the skill directory.${resourcesSection}`,
  };
}

export function renderSkillContent(
  skillName: string,
  skillContent: string,
  skillPath: string,
  options: RenderSkillContentOptions = {},
): string {
  const { content, footer } = prepareSkillContent(
    skillName,
    skillContent,
    skillPath,
    options,
  );
  return content + footer;
}

export async function loadRenderedSkillContent(
  skillName: string,
  options: RenderSkillContentOptions &
    ReadSkillContentOptions & {
      agentId?: string;
      skillsDir?: string;
    } = {},
): Promise<string> {
  const skillsDir = options.skillsDir ?? (await getResolvedSkillsDir());
  const { content: skillContent, path: skillPath } = await readSkillContent(
    skillName,
    skillsDir,
    options.agentId,
    options,
  );
  const { content, footer } = prepareSkillContent(
    skillName,
    skillContent,
    skillPath,
    options,
  );
  if (process.env.LETTA_SKILL_COMMAND_EXPANSION !== "1")
    return content + footer;

  // Validate invocation before executing commands, and expand only authored content.
  const { expandSkillCommands } = await import("./skill-command-expansion");
  return (await expandSkillCommands(content)) + footer;
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replace(/"/g, "&quot;");
}

export function wrapSkillContent(skillName: string, content: string): string {
  return `<${SKILL_CONTENT_TAG} name="${escapeXmlAttribute(skillName)}">\n${content}\n</${SKILL_CONTENT_TAG}>`;
}

export function wrapSkillPrompt(
  skillName: string,
  content: string,
  userRequest: string,
): string {
  const wrappedSkill = wrapSkillContent(skillName, content);
  return userRequest ? `${wrappedSkill}\n\n${userRequest}` : wrappedSkill;
}

export async function skill(
  args: SkillArgs,
  dependencies: ReadSkillContentOptions = {},
): Promise<SkillResult> {
  validateRequiredParams(args, ["skill"], "Skill");
  const { skill: skillName, toolCallId } = args;

  if (!skillName || typeof skillName !== "string") {
    throw new Error(
      'Invalid skill name. The "skill" parameter must be a non-empty string.',
    );
  }

  try {
    const agentId = getResolvedAgentId(args);
    const skillsDir = await getResolvedSkillsDir();

    const fullContent = await loadRenderedSkillContent(skillName, {
      ...dependencies,
      agentId,
      skillsDir,
    });

    if (toolCallId) {
      queueSkillContent(
        toolCallId,
        wrapSkillContent(skillName, fullContent),
        getSkillContentScope(args),
      );
    }

    return { message: `Launching skill: ${skillName}` };
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Failed to invoke skill "${skillName}": ${String(error)}`);
  }
}
