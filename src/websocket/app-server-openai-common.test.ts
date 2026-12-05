import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import type { Backend } from "@/backend";
import { __testSetBackend } from "@/backend";
import {
  handleListModels,
  resolveAgentForModel,
} from "@/websocket/app-server-openai-common";

interface TestAgent {
  id: string;
  name?: string | null;
}

function setLookupBackend(options: {
  retrieveAgent?: (agentId: string) => Promise<TestAgent>;
  listAgents?: (body?: Record<string, unknown>) => Promise<unknown>;
}): void {
  __testSetBackend({
    retrieveAgent:
      options.retrieveAgent ??
      (async (agentId: string) => {
        throw Object.assign(new Error(`Agent ${agentId} not found`), {
          name: "LocalBackendNotFoundError",
        });
      }),
    listAgents: options.listAgents ?? (async () => []),
  } as unknown as Backend);
}

afterEach(() => {
  __testSetBackend(null);
});

describe("OpenAI model agent resolution", () => {
  test("keeps duplicate model names ambiguous across search pages", async () => {
    const first = { id: "agent-local-first", name: "duplicate" };
    const second = { id: "agent-local-second", name: "duplicate" };
    const secondPage = {
      items: [second],
      hasNextPage: () => false,
    };
    setLookupBackend({
      listAgents: async () => ({
        items: [first],
        hasNextPage: () => true,
        getNextPage: async () => secondPage,
      }),
    });

    await expect(resolveAgentForModel("duplicate")).resolves.toBeNull();
  });

  test("propagates direct lookup permission errors to the request boundary", async () => {
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403 });
    setLookupBackend({
      retrieveAgent: async () => {
        throw forbidden;
      },
    });

    await expect(resolveAgentForModel("agent-cloud-secret")).rejects.toBe(
      forbidden,
    );
  });
});

describe("OpenAI model listing", () => {
  test("caps requests at 200 and lists every agent across local pages", async () => {
    const agents = Array.from({ length: 401 }, (_, index) => ({
      id: `agent-${index}`,
    }));
    const calls: Array<Record<string, unknown> | undefined> = [];
    setLookupBackend({
      listAgents: async (body) => {
        calls.push(body);
        const limit = body?.limit as number;
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(200);
        const start = body?.after
          ? agents.findIndex((agent) => agent.id === body.after) + 1
          : 0;
        return { items: agents.slice(start, start + limit) };
      },
    });
    let payload = "";
    const response = {
      writeHead: (status: number) => expect(status).toBe(200),
      end: (body: string) => {
        payload = body;
      },
    } as unknown as ServerResponse;

    await handleListModels(response);

    expect(calls).toHaveLength(3);
    expect(calls.map((body) => body?.after)).toEqual([
      undefined,
      "agent-199",
      "agent-399",
    ]);
    expect(
      JSON.parse(payload).data.map((model: { id: string }) => model.id),
    ).toEqual(agents.map((agent) => agent.id));
  });
});
