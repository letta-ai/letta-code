import { createHash } from "node:crypto";
import { getServerUrl } from "@/backend/api/server-url";

let currentScope: string | null = null;

export function listenerStateScope(): string | null {
  return currentScope;
}

export function setListenerStateScope(scope: string | null): void {
  currentScope = scope;
}

export function listenerStateServerUrl(): string {
  try {
    return getServerUrl();
  } catch {
    return process.env.LETTA_BASE_URL ?? "uninitialized";
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export function scopedStateHash(
  serverUrl: string,
  scope: string | null,
): string {
  return digest(scope ? `${serverUrl}\0${scope}` : serverUrl);
}

export function scopedStateName(
  serverUrl: string,
  scope: string | null,
): string {
  const base = Buffer.from(serverUrl).toString("base64url");
  return scope ? `${base}.${digest(scope)}` : base;
}
