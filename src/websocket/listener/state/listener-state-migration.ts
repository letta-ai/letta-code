import { dirname, join } from "node:path";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";
import {
  moveEntry,
  pathInfo,
} from "@/websocket/listener/state/listener-format";
import {
  listenerStateScope,
  listenerStateServerUrl,
  scopedStateHash,
  setListenerStateScope,
} from "@/websocket/listener/state/listener-state-scope";
import {
  durableDirectory,
  optionalBytes,
  publishExclusive,
} from "@/websocket/listener/state/state-files";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";

const SECONDARY_LISTENER_PREFIXES = [
  "desktop-direct-cloud:",
  "desktop-local-backend:",
];

function stateMoves(
  configRoot: string,
  serverUrl: string,
  scope: string,
): Array<[string, string]> {
  return [
    [
      dirname(inputDispositionPersistentPath(serverUrl, configRoot, null)),
      dirname(inputDispositionPersistentPath(serverUrl, configRoot, scope)),
    ],
    [
      defaultInterruptedTurnDirectory(serverUrl, configRoot, null),
      defaultInterruptedTurnDirectory(serverUrl, configRoot, scope),
    ],
    [
      defaultTurnFinishedDirectory(serverUrl, configRoot, null),
      defaultTurnFinishedDirectory(serverUrl, configRoot, scope),
    ],
  ];
}

async function claimUnscopedState(
  configRoot: string,
  serverUrl: string,
  scope: string,
): Promise<boolean> {
  const stateRoot = join(configRoot, "state");
  await durableDirectory(stateRoot);
  const claim = join(
    stateRoot,
    `${scopedStateHash(serverUrl, null)}.listener-owner`,
  );
  const owner = Buffer.from(scope);
  if (await publishExclusive(claim, owner)) return true;
  return (await optionalBytes(claim))?.equals(owner) === true;
}

export async function migrateUnscopedListenerState(
  scope: string,
  serverUrl: string,
  configRoot: string,
): Promise<void> {
  if (SECONDARY_LISTENER_PREFIXES.some((prefix) => scope.startsWith(prefix)))
    return;
  const moves = stateMoves(configRoot, serverUrl, scope);
  const pending: Array<[string, string]> = [];
  for (const [from, to] of moves) {
    if ((await pathInfo(from)) && !(await pathInfo(to)))
      pending.push([from, to]);
  }
  if (pending.length === 0) return;
  if (!(await claimUnscopedState(configRoot, serverUrl, scope))) return;
  for (const [from, to] of pending) {
    if ((await pathInfo(from)) && !(await pathInfo(to))) {
      try {
        await moveEntry(from, to);
      } catch (error) {
        if (
          ![
            "EPERM",
            "EBUSY",
            "EACCES",
            "ENOENT",
            "EEXIST",
            "ENOTEMPTY",
          ].includes((error as NodeJS.ErrnoException)?.code ?? "")
        )
          throw error;
      }
    }
  }
}

export async function adoptListenerStateScope(
  scope: string | undefined,
  serverUrl = listenerStateServerUrl(),
  configRoot = resolveGlobalConfigDir(),
): Promise<void> {
  if (!scope || listenerStateScope() === scope) return;
  await migrateUnscopedListenerState(scope, serverUrl, configRoot);
  setListenerStateScope(scope);
}
