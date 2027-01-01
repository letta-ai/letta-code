import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const USER_INPUT_STEP_TYPE = 14;
const PLANNER_RESPONSE_STEP_TYPE = 15;
const ERROR_STEP_TYPE = 17;
const DONE_STATUS = 3;
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\p{Cc}]*)/su;
const STATUS_ERROR = /(?<![A-Z_])[A-Z_]+ \(code \d{3}\): \P{Cc}+/u;
const TRANSPORT_ERROR =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|\bEOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;

function errorMessage(payload: unknown, report: string) {
  const text =
    payload instanceof Uint8Array ? new TextDecoder().decode(payload) : "";
  if (/\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/.test(text))
    return "You have reached your Antigravity quota for this period.";
  if (/\breason"?\s*:\s*"?VALIDATION_REQUIRED\b/.test(text))
    return "Verify your Google account, then retry this turn.";
  const api = API_ERROR.exec(text);
  if (api?.[2] && api[3])
    return `Error ${api[1]} (${api[3].trim()}): ${api[2].trim()}`;
  const status = STATUS_ERROR.exec(text);
  if (status) return status[0].trim();
  if (text.includes("request failed: stream idle timeout"))
    return "Antigravity timed out waiting for a response from the server. Retry this turn.";
  if (
    text.includes(
      "There was a network issue connecting to the server, please try again.",
    ) ||
    TRANSPORT_ERROR.test(text)
  )
    return "There was a network issue connecting to Antigravity. Retry this turn.";
  return report.trim() || "Antigravity stopped this turn because of an error.";
}

interface TurnSnapshot {
  home: string;
  sessionId: string;
  identity?: { dev: number; ino: number };
  startIndex: number;
}

async function sessionFile(home: string, sessionId: string) {
  let path = home;
  try {
    for (const part of [".gemini", "antigravity-cli", "conversations"]) {
      path = join(path, part);
      if (!(await lstat(path)).isDirectory()) return undefined;
    }
    path = join(path, `${sessionId}.db`);
    const identity = await lstat(path);
    if (
      !identity.isFile() ||
      identity.nlink !== 1 ||
      (await realpath(path)) !== path
    )
      return undefined;
    return { path, identity };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { path, identity: undefined };
    return undefined;
  }
}

async function readStep(
  path: string,
  startIndex?: number,
  steer?: string,
): Promise<Record<string, unknown> | undefined> {
  const dynamicImport = (specifier: string) => import(specifier);
  const sqlite = await dynamicImport("node:sqlite").catch(() => undefined);
  const database = sqlite?.DatabaseSync
    ? new sqlite.DatabaseSync(path, { readOnly: true })
    : new (await dynamicImport("bun:sqlite")).Database(path, {
        readonly: true,
      });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const steps = database
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'",
      )
      .get();
    if (!steps) return startIndex === undefined ? { idx: -1 } : undefined;
    if (startIndex === undefined)
      return database.prepare("SELECT max(idx) AS idx FROM steps").get();
    if (steer)
      return database
        .prepare(
          `SELECT 1 AS consumed FROM steps AS input
           JOIN steps AS reply ON reply.idx > input.idx
           WHERE input.idx > ? AND input.step_type = ?
             AND instr(input.step_payload, ?) > 0
             AND reply.step_type = ? AND reply.status = ? LIMIT 1`,
        )
        .get(
          startIndex,
          USER_INPUT_STEP_TYPE,
          new TextEncoder().encode(steer),
          PLANNER_RESPONSE_STEP_TYPE,
          DONE_STATUS,
        );
    return database
      .prepare(
        "SELECT step_type, substr(step_payload, 1, 16384) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1",
      )
      .get(startIndex);
  } finally {
    database.close();
  }
}

export async function snapshotAntigravityTurn(
  env: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<TurnSnapshot | undefined> {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const home = await realpath(env.HOME || env.USERPROFILE || homedir()).catch(
    () => undefined,
  );
  if (!home) return undefined;
  const file = await sessionFile(home, sessionId);
  if (!file) return undefined;
  if (!file.identity) return { home, sessionId, startIndex: -1 };
  const row = await readStep(file.path).catch(() => undefined);
  if (!row) return undefined;
  return {
    home,
    sessionId,
    identity: file.identity,
    startIndex: typeof row.idx === "number" ? row.idx : -1,
  };
}

async function turnStep(snapshot: TurnSnapshot | undefined, steer?: string) {
  if (!snapshot) return undefined;
  const { home, sessionId, identity, startIndex } = snapshot;
  const file = await sessionFile(home, sessionId);
  if (
    !file?.identity ||
    (identity &&
      (identity.dev !== file.identity.dev ||
        identity.ino !== file.identity.ino))
  )
    return undefined;
  return readStep(file.path, startIndex, steer).catch(() => undefined);
}

export async function antigravitySteerConsumed(
  snapshot: TurnSnapshot | undefined,
  prompt: string,
) {
  return (await turnStep(snapshot, prompt))?.consumed === 1;
}

export async function antigravityTurnError(
  snapshot: TurnSnapshot | undefined,
  stopReason: unknown,
  report: string,
) {
  switch (stopReason) {
    case "cancelled":
      return "Antigravity turn cancelled";
    case "refusal":
      return report.trim()
        ? `Antigravity refusal: ${report.trim()}`
        : "Antigravity refusal";
    case "max_tokens":
      return "Antigravity reached the token limit (max_tokens)";
    case "max_turn_requests":
      return "Antigravity reached the request limit (max_turn_requests)";
    case "error":
      return "Antigravity stopped this turn because of an error.";
    case "end_turn":
      break;
    default:
      return "Antigravity returned an unknown stop reason";
  }
  const step = await turnStep(snapshot);
  return step?.step_type === ERROR_STEP_TYPE
    ? errorMessage(step.payload, report)
    : undefined;
}
