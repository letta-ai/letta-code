import { setTimeout as sleep } from "node:timers/promises";
import { ToolResults } from "./tool-results.js";

export const toolsGroup = [
  {
    tools: Array.from({ length: 4 }, (_, i) => ({
      name: i ? `bench_lookup_${i}` : "bench_echo",
      description: "Return the supplied fixture key",
      parameters: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
      },
    })),
  },
];

function chunk(response, runId, fields) {
  return response.write(
    `data: ${JSON.stringify({ run_id: runId, ...fields })}\n\n`,
  );
}

export function createBackend({
  scopes,
  oracle,
  serviceMs,
  slow,
  onTool,
  outputDir,
}) {
  const active = new Map();
  const intervals = [];
  const gate = Promise.withResolvers();
  const requests = new Map();
  const toolResults = new ToolResults(outputDir, oracle.errors);
  const scopeById = new Map(
    scopes.map((scope) => [scope.conversation_id, scope]),
  );
  const searches = new Map(
    scopes.flatMap((scope, i) =>
      i % 5 === 4 ? [[scope, i % 10 === 4 ? "Grep" : "Glob"]] : [],
    ),
  );
  const agents = new Set(scopes.map((scope) => scope.agent_id));
  let peak = 0;
  let floodChunks = 0;
  let fence = 0;
  const claims = new Map();
  async function stream(scope, body, res) {
    const results =
      body.messages?.flatMap((message) => message.approvals ?? []) ?? [];
    const approvals = results.filter((result) =>
      result.tool_call_id?.startsWith("call-"),
    );
    const search = searches.get(scope);
    const otids =
      body.messages
        ?.filter((message) => message.role === "user")
        .map((message) => message.otid) ?? [];
    const previous = approvals[0]?.tool_call_id.slice("call-".length);
    const key = previous ? oracle.get(previous, scope)?.runKey : otids[0];
    if (!key || !oracle.get(key, scope))
      throw Error(
        `Unexpected backend input in ${scope.conversation_id}: ${key}`,
      );
    for (const approval of approvals) {
      const input = approval.tool_call_id.slice("call-".length);
      if (oracle.get(input, scope)?.runKey !== key)
        oracle.errors.push(`Foreign tool result for ${input}`);
      toolResults.observe(scope, input, "bench_echo", approval);
      if (search) {
        const local = results.find(
          (result) => result.tool_call_id === `search-${input}`,
        );
        toolResults.observe(scope, input, search, local);
      }
    }
    const run = `run-${key}`;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const delta = (content, id = `message-${key}`) =>
      chunk(res, run, {
        message_type: "assistant_message",
        id,
        content,
      });
    if (otids.length === 0) {
      delta("done");
    } else {
      for (const id of otids)
        oracle.observe("backend", id, scope, { runKey: key });
      const interval = {
        scope: scope.conversation_id,
        key,
        openedMs: performance.now(),
      };
      intervals.push(interval);
      active.set(scope.conversation_id, interval);
      peak = Math.max(peak, active.size);
      res.once("close", () => {
        interval.closedMs = performance.now();
        if (active.get(scope.conversation_id) === interval)
          active.delete(scope.conversation_id);
      });
      delta("ready");
      let scheduled = performance.now();
      if (!key.startsWith("prime-")) {
        await gate.promise;
        const flood = slow && scope === scopes[0];
        const started = performance.now();
        scheduled = started + serviceMs;
        const delayMs = flood ? 8 : 125;
        for (
          let batch = 0;
          performance.now() < started + serviceMs && !res.destroyed;
          batch++
        ) {
          for (let i = 0; i < (flood ? 16 : 1); i++) {
            const writable = delta(
              `${batch}.${i} ${"x".repeat(flood ? 8192 : 256)}`,
            );
            if (flood) floodChunks++;
            if (!writable && !res.destroyed) {
              await new Promise((resolve) => {
                const resume = () => {
                  res.off("drain", resume);
                  res.off("close", resume);
                  resolve();
                };
                res.once("drain", resume).once("close", resume);
              });
            }
          }
          await sleep(
            Math.max(1, started + (batch + 1) * delayMs - performance.now()),
          );
        }
      }
      if (res.destroyed) return;
      for (const input of otids) {
        onTool(input, scope, scheduled, search);
        chunk(res, run, {
          message_type: "approval_request_message",
          id: `message-tool-${input}`,
          tool_call: {
            tool_call_id: `call-${input}`,
            name: "bench_echo",
            arguments: JSON.stringify({ key: input }),
          },
        });
        if (search)
          chunk(res, run, {
            message_type: "approval_request_message",
            id: `message-search-${input}`,
            tool_call: {
              tool_call_id: `search-${input}`,
              name: search,
              arguments: JSON.stringify(
                search === "Grep"
                  ? { pattern: "benchmark marker", glob: "bench-fixture.txt" }
                  : { pattern: "bench-fixture.txt" },
              ),
            },
          });
      }
    }
    chunk(res, run, {
      message_type: "stop_reason",
      stop_reason: otids.length ? "requires_approval" : "end_turn",
    });
    res.end("data: [DONE]\n\n");
  }
  return {
    active,
    intervals,
    toolResults,
    get peak() {
      return peak;
    },
    get floodChunks() {
      return floodChunks;
    },
    release() {
      gate.resolve();
    },
    async handle({ request, response, url, body, connectionId }) {
      const route = url.pathname.replace(/\/$/, "");
      const [, version, kind, id, operation] = route.split("/");
      const method = request.method;
      const reply = (value) => response.end(JSON.stringify(value));
      const scope = scopeById.get(id);
      if (version === "v1" && kind === "conversations" && scope) {
        if (operation === "messages" && method === "POST")
          return stream(scope, body, response);
        if (operation === "messages" && method === "GET") return reply([]);
        if (!operation && method === "GET")
          return reply({
            id,
            agent_id: scope.agent_id,
            in_context_message_ids: [],
            tags: [],
          });
      }
      if (method === "GET" && route === "/v1/metadata/balance")
        return reply({
          billing_tier: "free",
          organization_id: "org-bench",
          total_balance: 0,
        });
      if (method === "GET" && route === "/v1/models") return reply([]);
      if (method === "POST" && route === "/v1/subagent-tools/list")
        return reply({ serverName: "bench", instructions: "", tools: [] });
      if (version === "v1" && kind === "agents" && agents.has(id)) {
        if (!operation && ["PATCH", "GET"].includes(method))
          return reply({
            id,
            name: id,
            tags: [],
            tools: [],
            memory: { blocks: [] },
            llm_config: { model: "bench" },
          });
        if (method === "GET") {
          if (operation === "repositories") return reply({ repositories: [] });
          if (operation === "runtime-status")
            return reply({
              agent_id: id,
              statuses: url.searchParams
                .get("conversation_ids")
                .split(",")
                .map((conversation_id) => {
                  const stream = active.get(conversation_id);
                  return {
                    conversation_id,
                    state: stream ? "ACTIVE" : "IDLE",
                    active_harness: stream
                      ? { connection_id: connectionId }
                      : null,
                    active_run_ids: stream ? [`run-${stream.key}`] : [],
                  };
                }),
            });
          if (
            ["messages", "tools", "blocks", "mcp-servers"].includes(operation)
          )
            return reply([]);
          if (operation === "secrets") return reply([]);
        }
        if (operation === "recovery-claims" && method === "POST") {
          const owner = body.connection_generation;
          const scopeId = body.conversation_id;
          let claim = claims.get(scopeId);
          if (
            body.action === "acquire" &&
            (!claim || claim.expires_at < Date.now())
          ) {
            claim = { owner, token: `claim-${++fence}`, fence };
            claims.set(scopeId, claim);
          }
          if (
            claim?.owner !== owner ||
            (body.action !== "acquire" && body.token !== claim.token)
          ) {
            response.statusCode = 409;
            return reply({ error: "owner_mismatch" });
          }
          claim.expires_at = Date.now() + 15_000;
          if (body.action === "release" || body.action === "complete")
            claims.delete(scopeId);
          return reply({
            ...claim,
            completed: body.action === "complete",
            released: body.action === "release",
          });
        }
      }
      const path = `${method} ${route}`;
      requests.set(path, (requests.get(path) ?? 0) + 1);
      response.statusCode = 404;
      reply({ error: `Unhandled fixture request: ${path}` });
    },
    unhandled: requests,
  };
}
