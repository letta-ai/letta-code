import { getAgentRuntimeStatus } from "@/backend/api/agents";
import { ApiRequestError, apiRequest } from "@/backend/api/request";
import { debugWarn } from "@/utils/debug";
import { requiresSyncRecovery } from "./interrupted-turn-read";
import {
  isInboundTeleportExpected,
  isRuntimeTeleportPending,
} from "./teleport";
import type {
  ActiveRecoveryClaim,
  ConversationRuntime,
  ListenerConnectionState,
} from "./types";

const RECOVERY_CLAIM_TTL_MS = 15_000;
const RECOVERY_CLAIM_RENEW_MS = 5_000;
const RECOVERY_CLAIM_EXPIRY_MARGIN_MS = 500;

type RecoveryClaimResponse = {
  token?: string;
  fence?: number;
  expires_at?: string | number;
  released?: boolean;
  completed?: boolean;
};

type RecoveryClaimAction = "acquire" | "renew" | "release" | "complete";

type RecoveryClaimRequest = (
  agentId: string,
  body: {
    action: RecoveryClaimAction;
    conversation_id: string;
    connection_id: string;
    connection_generation: string;
    token?: string;
    ttl_seconds?: number;
  },
) => Promise<RecoveryClaimResponse>;

export type RecoveryClaimDependencies = {
  request?: RecoveryClaimRequest;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (timer: unknown) => void;
  now?: () => number;
};

const defaultRecoveryClaimRequest: RecoveryClaimRequest = (agentId, body) =>
  apiRequest(
    "POST",
    `/v1/agents/${encodeURIComponent(agentId)}/recovery-claims`,
    body,
    { signal: AbortSignal.timeout(5_000) },
  );

export class RecoveryClaim {
  private timer: unknown;
  private renewalInFlight = false;
  private stopped = false;
  private ownershipLost = false;
  private localExpiresAt: number;

  constructor(
    readonly runtime: ConversationRuntime,
    readonly agentId: string,
    readonly conversationId: string,
    readonly connectionId: string,
    readonly connectionGeneration: string,
    readonly token: string,
    readonly fence: number,
    private readonly request: RecoveryClaimRequest,
    private readonly schedule: (
      callback: () => void,
      delayMs: number,
    ) => unknown,
    private readonly cancel: (timer: unknown) => void,
    private readonly onLost: () => void,
    private readonly now: () => number,
    localExpiresAt: number,
  ) {
    this.localExpiresAt = localExpiresAt;
    this.scheduleRenewal();
  }

  get owned(): boolean {
    if (this.ownershipLost || this.stopped) return false;
    if (
      this.now() >= this.localExpiresAt ||
      this.runtime.listener.connectionId !== this.connectionId ||
      this.runtime.listener.connectionGeneration !== this.connectionGeneration
    ) {
      this.lose();
      return false;
    }
    return true;
  }

  private lose(): void {
    if (this.ownershipLost) return;
    this.ownershipLost = true;
    this.stopTimer();
    this.runtime.listener.activeRecoveryClaims?.delete(this);
    this.onLost();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      this.cancel(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleRenewal(): void {
    if (this.stopped || this.ownershipLost) return;
    this.timer = this.schedule(() => {
      void this.renew();
    }, RECOVERY_CLAIM_RENEW_MS);
  }

  async renew(): Promise<boolean> {
    if (this.stopped || this.ownershipLost || this.renewalInFlight)
      return false;
    if (!this.owned) return false;
    this.stopTimer();
    this.renewalInFlight = true;
    const requestedAt = this.now();
    try {
      const response = await this.request(this.agentId, {
        action: "renew",
        conversation_id: this.conversationId,
        connection_id: this.connectionId,
        connection_generation: this.connectionGeneration,
        token: this.token,
        ttl_seconds: RECOVERY_CLAIM_TTL_MS / 1_000,
      });
      if (this.stopped || this.ownershipLost) return false;
      if (
        response.token !== this.token ||
        response.fence !== this.fence ||
        typeof response.expires_at !== "number" ||
        this.runtime.listener.connectionId !== this.connectionId ||
        this.runtime.listener.connectionGeneration !== this.connectionGeneration
      ) {
        this.lose();
        return false;
      }
      this.localExpiresAt =
        requestedAt + RECOVERY_CLAIM_TTL_MS - RECOVERY_CLAIM_EXPIRY_MARGIN_MS;
      return true;
    } catch (error) {
      debugWarn("recovery", "Recovery claim renewal failed", error);
      if (!this.stopped && !this.ownershipLost) this.lose();
      return false;
    } finally {
      this.renewalInFlight = false;
      this.scheduleRenewal();
    }
  }

  async complete(): Promise<boolean> {
    if (!this.owned) {
      this.lose();
      return false;
    }
    this.stopped = true;
    this.stopTimer();
    this.runtime.listener.activeRecoveryClaims?.delete(this);
    try {
      const response = await this.request(this.agentId, {
        action: "complete",
        conversation_id: this.conversationId,
        connection_id: this.connectionId,
        connection_generation: this.connectionGeneration,
        token: this.token,
      });
      if (response.completed !== true) {
        this.lose();
        return false;
      }
      return true;
    } catch (error) {
      debugWarn("recovery", "Recovery claim completion failed", error);
      this.lose();
      return false;
    }
  }

  async release(): Promise<void> {
    if (!this.owned) {
      this.abandon();
      return;
    }
    this.stopped = true;
    this.stopTimer();
    this.runtime.listener.activeRecoveryClaims?.delete(this);
    try {
      await this.request(this.agentId, {
        action: "release",
        conversation_id: this.conversationId,
        connection_id: this.connectionId,
        connection_generation: this.connectionGeneration,
        token: this.token,
      });
    } catch (error) {
      debugWarn("recovery", "Recovery claim release failed", error);
    }
  }

  revoke(): void {
    if (this.stopped || this.ownershipLost) return;
    this.lose();
    void this.request(this.agentId, {
      action: "release",
      conversation_id: this.conversationId,
      connection_id: this.connectionId,
      connection_generation: this.connectionGeneration,
      token: this.token,
    }).catch((error) => {
      debugWarn("recovery", "Recovery claim revocation release failed", error);
    });
  }

  abandon(): void {
    this.stopped = true;
    this.stopTimer();
    this.runtime.listener.activeRecoveryClaims?.delete(this);
  }
}

export function revokeRecoveryClaims(
  listener: ConversationRuntime["listener"],
  connectionId?: string,
  connectionGeneration?: string,
): void {
  for (const claim of [...(listener.activeRecoveryClaims ?? [])]) {
    if (connectionId && claim.connectionId !== connectionId) continue;
    if (
      connectionGeneration &&
      claim.connectionGeneration !== connectionGeneration
    )
      continue;
    claim.revoke();
  }
}

export const MAX_RECOVERY_FAILURES = 5;
type RecoveryRetries = { count: number; refused: boolean };
const retryCounts = new WeakMap<
  object,
  {
    generation: string | null | undefined;
    scopes: Map<string, RecoveryRetries>;
  }
>();

function recoveryRetries(listener: ConversationRuntime["listener"]) {
  const generation = listener.connectionGeneration;
  let state = retryCounts.get(listener);
  if (!state || state.generation !== generation) {
    state = { generation, scopes: new Map() };
    retryCounts.set(listener, state);
  }
  return state.scopes;
}

export function recoveryRetryCount(
  listener: ConversationRuntime["listener"],
  key: string,
): number {
  return recoveryRetries(listener).get(key)?.count ?? 0;
}

export function finishRecoveryRetries(
  listener: ConversationRuntime["listener"],
  key: string,
): void {
  recoveryRetries(listener).delete(key);
}

export function recoveryRetryDelay(
  listener: ConversationRuntime["listener"],
  key: string,
  base: number,
  failedClaim?: RecoveryAuthority | null,
): number {
  const scopes = recoveryRetries(listener);
  const state = scopes.get(key) ?? { count: 0, refused: false };
  if (state.count >= MAX_RECOVERY_FAILURES) return Infinity;
  if (!state.refused && !failedClaim) return base;
  state.refused = false;
  state.count++;
  scopes.set(key, state);
  if (state.count === MAX_RECOVERY_FAILURES) {
    debugWarn(
      "recovery",
      "Recovery claim retry limit reached; retaining work until reconnect",
    );
    return Infinity;
  }
  return Math.min(base * 2 ** (state.count - 1), 300_000);
}

export type RecoveryAuthority = ActiveRecoveryClaim &
  Pick<RecoveryClaim, "complete">;

export function isSyncRecoveryCurrent(
  listener: ConversationRuntime["listener"],
  connection: ListenerConnectionState,
  generation: string,
): boolean {
  return (
    !listener.intentionallyClosed &&
    listener.connectionId === connection.id &&
    listener.connectionGeneration === generation &&
    listener.connections.get(connection.id) === connection &&
    !connection.cancellation.signal.aborted &&
    listener.acceptedInputDispositionLedger.journal?.store.lease.isHeld === true
  );
}

export function syncRecoveryAuthority(
  connection: ListenerConnectionState,
  generation: string,
) {
  return (
    runtime: ConversationRuntime,
    onLost: () => void = () => {},
  ): RecoveryAuthority | null => {
    const { listener } = runtime;
    const current = () =>
      isSyncRecoveryCurrent(listener, connection, generation);
    if (!current() || hasRecoveryHandoff(runtime)) return null;
    listener.activeRecoveryClaims ??= new Set();
    const claims = listener.activeRecoveryClaims;
    const claim: RecoveryAuthority = {
      connectionId: connection.id,
      connectionGeneration: generation,
      get owned() {
        if (!current()) this.revoke();
        return claims.has(this);
      },
      revoke() {
        if (claims.delete(this)) onLost();
      },
      abandon() {
        claims.delete(this);
      },
      async release() {
        this.abandon();
      },
      async complete() {
        return this.owned && claims.delete(this);
      },
    };
    claims.add(claim);
    return claim;
  };
}

export async function acquireRecoveryClaim(
  runtime: ConversationRuntime,
  onLost: () => void = () => {},
  dependencies: RecoveryClaimDependencies = {},
): Promise<RecoveryClaim | null> {
  const connectionId = runtime.listener.connectionId;
  const connectionGeneration = runtime.listener.connectionGeneration;
  if (!connectionId?.startsWith("conn-")) return null;
  if (!connectionGeneration) return null;
  if (!runtime.agentId || requiresSyncRecovery(runtime)) return null;
  const request = dependencies.request ?? defaultRecoveryClaimRequest;
  const now = dependencies.now ?? Date.now;
  try {
    const requestedAt = now();
    const response = await request(runtime.agentId, {
      action: "acquire",
      conversation_id: runtime.conversationId,
      connection_id: connectionId,
      connection_generation: connectionGeneration,
      ttl_seconds: RECOVERY_CLAIM_TTL_MS / 1_000,
    });
    if (
      typeof response.token !== "string" ||
      typeof response.fence !== "number" ||
      typeof response.expires_at !== "number"
    ) {
      return null;
    }
    if (
      runtime.listener.connectionId !== connectionId ||
      runtime.listener.connectionGeneration !== connectionGeneration ||
      hasRecoveryHandoff(runtime)
    ) {
      try {
        await request(runtime.agentId, {
          action: "release",
          conversation_id: runtime.conversationId,
          connection_id: connectionId,
          connection_generation: connectionGeneration,
          token: response.token,
        });
      } catch (error) {
        debugWarn("recovery", "Stale recovery claim release failed", error);
      }
      return null;
    }
    const claim = new RecoveryClaim(
      runtime,
      runtime.agentId,
      runtime.conversationId,
      connectionId,
      connectionGeneration,
      response.token,
      response.fence,
      request,
      dependencies.schedule ??
        ((callback, delay) => setTimeout(callback, delay)),
      dependencies.cancel ??
        ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)),
      onLost,
      now,
      requestedAt + RECOVERY_CLAIM_TTL_MS - RECOVERY_CLAIM_EXPIRY_MARGIN_MS,
    );
    runtime.listener.activeRecoveryClaims ??= new Set();
    runtime.listener.activeRecoveryClaims.add(claim);
    return claim;
  } catch (error) {
    if (
      error instanceof ApiRequestError &&
      error.status === 409 &&
      /"owner_mismatch"/.test(error.responseText)
    ) {
      if (
        runtime.listener.connectionGeneration === connectionGeneration &&
        runtime.listener.connectionId === connectionId
      ) {
        const scopes = recoveryRetries(runtime.listener);
        const state = scopes.get(runtime.key) ?? { count: 0, refused: false };
        state.refused = true;
        scopes.set(runtime.key, state);
      }
      return null;
    }
    debugWarn("recovery", "Recovery claim acquisition failed", error);
    return null;
  }
}

function hasRecoveryHandoff(runtime: ConversationRuntime): boolean {
  return (
    isInboundTeleportExpected(runtime) ||
    isRuntimeTeleportPending(
      runtime.listener,
      runtime.agentId,
      runtime.conversationId,
    )
  );
}

export type RecoveryEligibility = "owned" | "conflict" | "unavailable";

export async function resolveRecoveryEligibility(
  runtime: ConversationRuntime,
  override?: (runtime: ConversationRuntime) => Promise<boolean>,
): Promise<RecoveryEligibility> {
  if (!override) return getRecoveryEligibility(runtime);
  return (await override(runtime)) ? "owned" : "conflict";
}

export async function getRecoveryEligibility(
  runtime: ConversationRuntime,
  readStatus = getAgentRuntimeStatus,
): Promise<RecoveryEligibility> {
  if (hasRecoveryHandoff(runtime)) return "conflict";
  const connectionId = runtime.listener.connectionId;
  if (!connectionId?.startsWith("conn-")) {
    return "owned";
  }
  if (!runtime.agentId) return "owned";
  try {
    const snapshot = await readStatus(
      runtime.agentId,
      [runtime.conversationId],
      AbortSignal.timeout(5_000),
    );
    if (
      hasRecoveryHandoff(runtime) ||
      runtime.listener.connectionId !== connectionId
    )
      return "conflict";
    const status = snapshot.statuses.find(
      (entry) => entry.conversation_id === runtime.conversationId,
    );
    if (!status || status.has_conflicting_listeners) return "conflict";
    if (status.active_harness)
      return status.active_harness.connection_id === connectionId
        ? "owned"
        : "conflict";
    return status.state === "IDLE" ? "owned" : "conflict";
  } catch (error) {
    debugWarn(
      "recovery",
      "Could not verify conversation recovery ownership",
      error,
    );
    return "unavailable";
  }
}

export async function canRecoverConversation(
  runtime: ConversationRuntime,
  readStatus = getAgentRuntimeStatus,
): Promise<boolean> {
  return (await getRecoveryEligibility(runtime, readStatus)) === "owned";
}
