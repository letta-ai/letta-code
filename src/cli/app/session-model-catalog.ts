import type {
  LettaAgentClient,
  LettaCodeSession,
  ListModelsResult,
} from "@letta-ai/letta-agent-sdk";
import {
  loadSessionModelContext,
  projectModelPicker,
  sessionHasDistinctMaxTier,
} from "@/cli/app/session-model-selection";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import type { ListModelsResponseMessage } from "@/types/protocol_v2";

export class SessionModelCatalog {
  value?: ListModelsResult;
  private pending?: { force: boolean; promise: Promise<ListModelsResult> };

  constructor(
    private readonly session: LettaCodeSession,
    private readonly read: () => Snapshot | undefined,
    private readonly update: (patch: Partial<Snapshot>) => void,
  ) {}

  prefetch(
    ready: Awaited<ReturnType<LettaCodeSession["ready"]>>,
    management: Pick<LettaAgentClient, "agents" | "conversations"> | undefined,
  ) {
    const catalog = this.load();
    const context = loadSessionModelContext(ready, management);
    void Promise.all([catalog, context])
      .then(([value]) => {
        const state = this.read();
        const model = state?.modelEntry ?? state?.model;
        if (state?.modelHasDistinctMaxTier === undefined && model)
          this.update({
            modelHasDistinctMaxTier: sessionHasDistinctMaxTier(value, model),
          });
      })
      .catch(() => {});
    void context
      .then((context) => {
        const state = this.read();
        if (!state || !context) return;
        const patch = state.modelConfiguration
          ? { agentName: context.agentName }
          : context;
        this.update({
          ...patch,
          ...(state.picker?.kind === "model" &&
            projectModelPicker(
              this.value,
              { ...state, ...patch },
              !this.value && !!this.pending,
            )),
        });
      })
      .catch(() => {});
  }

  open() {
    const state = this.read();
    if (!state) return;
    this.update({ ...projectModelPicker(this.value, state), error: undefined });
    if (!this.value)
      void this.load().catch((error) => {
        if (
          this.read()?.picker?.kind === "model" &&
          !this.value &&
          !this.pending
        ) {
          this.update({
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
  }

  load = (force = false): Promise<ListModelsResult> => {
    if (this.value && !force) return Promise.resolve(this.value);
    if (this.pending && (!force || this.pending.force))
      return this.pending.promise;

    const promise = Promise.resolve()
      .then(() => (force ? this.refresh() : this.session.listModels()))
      .then((catalog) => {
        if (this.pending?.promise === promise) this.value = catalog;
        return catalog;
      })
      .finally(() => {
        if (this.pending?.promise !== promise) return;
        this.pending = undefined;
        const state = this.read();
        if (state?.picker?.kind === "model")
          this.update({
            ...projectModelPicker(this.value, state, false),
            ...(!state.picker.models && this.value && { error: undefined }),
          });
      });
    this.pending = { force, promise };
    return promise;
  };

  private async refresh(): Promise<ListModelsResult> {
    const response = await this.session.sendCommand<
      ListModelsResponseMessage & Record<string, unknown>
    >(
      { type: "list_models", force: true },
      { responseType: "list_models_response" },
    );
    if (!response.success)
      throw new Error(response.error ?? "Could not refresh models");
    return {
      entries: response.entries,
      availableHandles: response.available_handles,
      byokProviderAliases: response.byok_provider_aliases,
    };
  }
}
