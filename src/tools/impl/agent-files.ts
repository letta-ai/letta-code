import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { ResolvedSandboxEnvironment } from "@/backend/api/environments";
import {
  type AgentFileDestination,
  uploadAgentFiles,
} from "@/backend/api/sandbox-files";
import { assertPathAllowed } from "@/permissions/org-file-policy";
import {
  getCurrentWorkingDirectory,
  getRuntimeContext,
} from "@/runtime-context";
import { expandFilePath } from "@/utils/file-path";
import { resizeImageIfNeeded } from "@/utils/image-resize";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 12 * 1024 * 1024;
export const SUBAGENT_FILE_PATHS_ENV = "LETTA_SUBAGENT_FILE_PATHS";

export interface AgentFile {
  path: string;
  name: string;
  source: string;
  size: number;
  dev: number;
  ino: number;
}

const imageTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

async function authorizeRead(path: string) {
  const { checkToolPermission } = await import("@/tools/manager");
  const ctx = getRuntimeContext();
  const result = await checkToolPermission(
    "Read",
    { file_path: path },
    getCurrentWorkingDirectory(),
    ctx?.permissionMode ? { mode: ctx.permissionMode } : undefined,
    ctx?.agentId ?? undefined,
    ctx?.toolContextId,
  );
  if (result.decision !== "allow")
    throw new Error(result.reason ?? "Read permission required");
}

export async function validateAgentFiles(
  paths: unknown,
  authorize = authorizeRead,
): Promise<AgentFile[]> {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 10)
    throw new Error("file_paths must contain 1 to 10 paths");
  const files: AgentFile[] = [];
  let total = 0;
  for (const input of paths) {
    if (typeof input !== "string" || !input.length)
      throw new Error("file_paths entries must be nonempty strings");
    try {
      const path = expandFilePath(input, getCurrentWorkingDirectory());
      await authorize(path);
      const source = await realpath(path);
      if (source !== path) await authorize(source);
      const expected = await stat(source);
      if (!expected.isFile()) throw new Error("expected a regular file");
      const handle = await open(
        source,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        const current = await handle.stat();
        if (
          (await realpath(source)) !== source ||
          !current.isFile() ||
          current.ino !== expected.ino ||
          current.dev !== expected.dev
        )
          throw new Error("file changed during validation");
        total += current.size;
        if (total > MAX_BYTES) throw new Error("files exceed the 32 MiB limit");
        files.push({
          path: source,
          name: basename(path),
          source,
          size: current.size,
          dev: current.dev,
          ino: current.ino,
        });
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw new Error(
        `${input}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return files;
}

async function readAgentFile(file: AgentFile) {
  assertPathAllowed(file.source);
  const handle = await open(
    file.source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.size !== file.size ||
      current.dev !== file.dev ||
      current.ino !== file.ino
    )
      throw new Error(`${file.source}: file changed after validation`);
    const bytes = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead)
        throw new Error(`${file.source}: file truncated during read`);
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export function agentFilePrompt(prompt: string, files: AgentFile[]) {
  if (!files.length) return prompt;
  return (
    prompt +
    "\n\nFiles:\n" +
    files.map((file) => JSON.stringify(file.path)).join("\n")
  );
}

export function imagePaths(files: AgentFile[]) {
  return files
    .filter((file) => imageTypes[extname(file.name).toLowerCase()])
    .map((file) => file.path);
}

export async function agentImageContent(
  files: AgentFile[],
  budget = MAX_PREVIEW_BYTES,
) {
  const images: Base64ImageContentPart[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const mimeType = imageTypes[extname(file.name).toLowerCase()];
    if (!mimeType) continue;
    const bytes = await readAgentFile(file);
    try {
      const image = await resizeImageIfNeeded(bytes, mimeType);
      if (image.data.length <= budget) {
        budget -= image.data.length;
        images.push({
          type: "image",
          source: {
            type: "base64",
            media_type: image.mediaType,
            data: image.data,
          },
        });
        continue;
      }
    } catch {}
    skipped.push(file.path);
  }
  const fallback = skipped.length
    ? "\nImage preview unavailable. Open the file on disk: " +
      skipped.map((path) => JSON.stringify(path)).join(", ")
    : "";
  return { images, fallback };
}

export async function agentFileContent(
  content: MessageCreate["content"],
  files: AgentFile[],
): Promise<MessageCreate["content"]> {
  if (!files.length) return content;
  const { images, fallback } = await agentImageContent(
    files,
    Math.max(0, MAX_PREVIEW_BYTES - Buffer.byteLength(JSON.stringify(content))),
  );
  const parts =
    typeof content === "string"
      ? [{ type: "text" as const, text: content }]
      : content;
  return [
    ...parts,
    { type: "text", text: agentFilePrompt("", files).trimStart() + fallback },
    ...images,
  ];
}

export async function stageAgentFiles(
  files: AgentFile[],
  destination: AgentFileDestination,
  signal?: AbortSignal,
  upload = uploadAgentFiles,
) {
  const form = new FormData();
  for (const file of files) {
    const bytes = await readAgentFile(file);
    form.append("file", new Blob([bytes]), file.name);
  }
  const result = await upload(destination, form, signal);
  if (result.files.length !== files.length)
    throw new Error("File preparation returned incomplete paths");
  return {
    deviceId: result.device_id,
    files: files.map((file, index) => {
      const saved = result.files[index];
      if (!saved?.path)
        throw new Error("File preparation returned incomplete paths");
      return { ...file, path: saved.path };
    }),
  };
}

export async function externalFileInput(
  prompt: string,
  files: AgentFile[],
  harness: string,
) {
  const text = agentFilePrompt(prompt, files);
  if (
    files.length &&
    (harness === "claude-code" || harness === "antigravity")
  ) {
    const { images, fallback } = await agentImageContent(files);
    return { prompt: text + fallback, images };
  }
  if (files.length && harness === "codex")
    return { prompt: text, imagePaths: imagePaths(files) };
  return { prompt: text };
}

export async function remoteFileInput(
  files: AgentFile[] | undefined,
  prompt: string,
  parent: {
    agentId: string;
    conversationId: string;
    actingUserId?: string | null;
  },
  environment: ResolvedSandboxEnvironment,
  signal?: AbortSignal,
) {
  if (!files?.length) return { prompt };
  const ctx = getRuntimeContext();
  let received = files;
  if (
    !(
      ctx?.environmentDeviceId &&
      environment.deviceId === ctx.environmentDeviceId
    ) &&
    !(ctx?.connectionId && environment.connectionId === ctx.connectionId)
  ) {
    const result = await stageAgentFiles(
      files,
      {
        ...parent,
        computer: environment.connectionId ?? environment.deviceId,
        sandboxId: environment.sandboxId,
      },
      signal,
    );
    if (result.deviceId && result.deviceId !== environment.deviceId)
      throw new Error("File destination changed before dispatch");
    received = result.files;
  }
  if (environment.metadata?.subagent_file_paths === true)
    return { prompt, file_paths: received.map((file) => file.path) };
  return { prompt: agentFilePrompt(prompt, received) };
}
