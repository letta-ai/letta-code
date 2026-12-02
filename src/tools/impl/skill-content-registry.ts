interface QueuedSkillContent {
  toolCallId: string;
  content: string;
}

export interface SkillContentScope {
  agentId?: string | null;
  conversationId?: string | null;
}

const queuedContentByScope = new Map<string, QueuedSkillContent[]>();

function scopeKey(scope: SkillContentScope | undefined): string {
  return JSON.stringify([
    scope?.agentId ?? null,
    scope?.conversationId ?? null,
  ]);
}

export function queueSkillContent(
  toolCallId: string,
  content: string,
  scope?: SkillContentScope,
): void {
  const key = scopeKey(scope);
  const queue = queuedContentByScope.get(key);
  if (queue) {
    queue.push({ toolCallId, content });
  } else {
    queuedContentByScope.set(key, [{ toolCallId, content }]);
  }
}

export function consumeQueuedSkillContent(
  scope?: SkillContentScope,
): QueuedSkillContent[] {
  if (!scope) {
    const consumed = [...queuedContentByScope.values()].flat();
    queuedContentByScope.clear();
    return consumed;
  }
  const keys = [scopeKey(undefined), scopeKey(scope)];
  const consumed = [...new Set(keys)].flatMap(
    (key) => queuedContentByScope.get(key) ?? [],
  );
  for (const key of keys) {
    queuedContentByScope.delete(key);
  }
  return consumed;
}
