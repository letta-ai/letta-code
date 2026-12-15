import type { AudioContent, Base64AudioSource } from "@/utils/audio-media";

export interface ImageEntry {
  data: string;
  mediaType: string;
  filename?: string;
}

const textRegistry = new Map<number, string>();

const imageRegistry = new Map<number, ImageEntry>();
const audioRegistry = new Map<number, Base64AudioSource>();
const mediaPlaceholder = /\[(Image|Audio) #(\d+)\]/g;

let nextId = 1;

export function allocateAudio(source: Base64AudioSource): number {
  const id = nextId++;
  audioRegistry.set(id, source);
  return id;
}

export function allocatePaste(content: string): number {
  const id = nextId++;
  textRegistry.set(id, content);
  return id;
}

export function resolvePlaceholders(text: string): string {
  if (!text) return text;
  let result = text.replace(
    /\[Pasted text #(\d+) \+(\d+) lines\]/g,
    (_match, idStr) => {
      const id = Number(idStr);
      const content = textRegistry.get(id);
      return content !== undefined ? content : _match;
    },
  );
  result = result.replace(/↵/g, "\n");
  return result;
}

export function extractTextPlaceholderIds(text: string): number[] {
  const ids: number[] = [];
  if (!text) return ids;
  const re = /\[Pasted text #(\d+) \+(\d+) lines\]/g;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: Standard pattern for regex matching
  while ((match = re.exec(text)) !== null) {
    const id = Number(match[1]);
    if (!Number.isNaN(id)) ids.push(id);
  }
  return ids;
}

export function hasAnyTextPlaceholders(text: string): boolean {
  return /\[Pasted text #\d+ \+\d+ lines\]/.test(text || "");
}

export function allocateImage(args: {
  data: string;
  mediaType: string;
  filename?: string;
}): number {
  const id = nextId++;
  imageRegistry.set(id, {
    data: args.data,
    mediaType: args.mediaType,
    filename: args.filename,
  });
  return id;
}

export function getImage(id: number): ImageEntry | undefined {
  return imageRegistry.get(id);
}

export function extractImagePlaceholderIds(text: string): number[] {
  const ids: number[] = [];
  if (!text) return ids;
  const re = /\[Image #(\d+)\]/g;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: Standard pattern for regex matching
  while ((match = re.exec(text)) !== null) {
    const id = Number(match[1]);
    if (!Number.isNaN(id)) ids.push(id);
  }
  return ids;
}

export function hasAnyImagePlaceholders(text: string): boolean {
  return /\[Image #\d+\]/.test(text || "");
}

export function clearPlaceholdersInText(text: string): void {
  releaseDiscardedPlaceholders(text);
}

export function releaseDiscardedPlaceholders(
  discardedText: string,
  keepTexts: ReadonlyArray<string | null | undefined> = [],
): void {
  if (!discardedText) return;
  const keptTextIds = new Set<number>();
  const keptMedia = new Set<string>();
  for (const text of keepTexts) {
    if (!text) continue;
    for (const id of extractTextPlaceholderIds(text)) keptTextIds.add(id);
    for (const placeholder of text.match(mediaPlaceholder) ?? [])
      keptMedia.add(placeholder);
  }
  for (const id of extractTextPlaceholderIds(discardedText)) {
    if (!keptTextIds.has(id)) textRegistry.delete(id);
  }
  for (const [placeholder, kind, id] of discardedText.matchAll(
    mediaPlaceholder,
  )) {
    if (keptMedia.has(placeholder)) continue;
    const registry = kind === "Audio" ? audioRegistry : imageRegistry;
    registry.delete(Number(id));
  }
}

type Base64ImageSource = { type: "base64"; media_type: string; data: string };
type ContentPart =
  | AudioContent
  | { type: "text"; text: string }
  | { type: "image"; source: Base64ImageSource };

export function buildMessageContentFromDisplay(text: string): ContentPart[] {
  const parts: ContentPart[] = [];
  if (!text) return [{ type: "text", text: "" }];

  let lastIdx = 0;

  const pushText = (s: string) => {
    if (!s) return;
    const resolved = resolvePlaceholders(s);
    if (resolved.length === 0) return;
    const prev = parts[parts.length - 1];
    if (prev && prev.type === "text") {
      prev.text = (prev.text || "") + resolved;
    } else {
      parts.push({ type: "text", text: resolved });
    }
  };

  for (const match of text.matchAll(mediaPlaceholder)) {
    const [placeholder, kind, rawId] = match;
    pushText(text.slice(lastIdx, match.index));
    const id = Number(rawId);
    const audio = kind === "Audio" ? audioRegistry.get(id) : undefined;
    const img = kind === "Image" ? getImage(id) : undefined;
    if (audio) {
      parts.push({ type: "audio", source: audio });
    } else if (img?.data) {
      parts.push({
        type: "image",
        source: {
          type: "base64",
          media_type: img.mediaType || "image/jpeg",
          data: img.data,
        },
      });
    } else {
      pushText(placeholder);
    }
    lastIdx = match.index + placeholder.length;
  }
  pushText(text.slice(lastIdx));

  if (parts.length === 0) return [{ type: "text", text }];
  return parts;
}
