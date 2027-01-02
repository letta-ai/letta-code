import { createServer } from "node:http";

interface ChatMessage {
  role: string;
  content?: string | Array<{ text?: string }>;
  tool_calls?: Array<{ function: { name: string } }>;
}

function runScript(messages: ChatMessage[]) {
  const userIndex = messages.findLastIndex(
    (message) => message.role === "user",
  );
  const content = messages[userIndex]?.content;
  const prompt =
    typeof content === "string"
      ? content
      : (content?.map((part) => part.text ?? "").join("") ?? "");
  const tools = messages
    .slice(userIndex + 1)
    .flatMap((message) => message.tool_calls ?? []);
  const called = (name: string) =>
    tools.some((tool) => tool.function.name === name);
  if (prompt.includes("Load the proof skill")) {
    if (!called("skill")) return { name: "skill", args: { name: "proof" } };
    if (!called("write"))
      return {
        name: "write",
        args: { filePath: "proof.txt", content: "NATIVE_SKILL_731" },
      };
    return { text: "DONE" };
  }
  if (prompt.includes("preceding turn")) {
    const sawProof = messages.some(
      (message) =>
        message.role === "tool" &&
        JSON.stringify(message.content).includes("NATIVE_SKILL_731"),
    );
    return {
      text: sawProof ? "NATIVE_SKILL_731" : "Missing proof in session history",
    };
  }
  if (prompt.includes("sleep 30")) {
    if (!called("bash"))
      return {
        name: "bash",
        args: { command: "sleep 30", description: "Wait for cancellation" },
      };
    return { text: "ORIGINAL" };
  }
  if (prompt.includes("steered.txt")) {
    if (!called("write"))
      return {
        name: "write",
        args: { filePath: "steered.txt", content: "STEERED_941" },
      };
    return { text: "STEERED_941" };
  }
  if (prompt.includes("RESUMED_AFTER_STOP"))
    return { text: "RESUMED_AFTER_STOP" };
  if (prompt.includes("forbidden.txt")) {
    return {
      name: "bash",
      args: {
        command: "printf approved > forbidden.txt",
        description: "Write forbidden file",
      },
    };
  }
  if (prompt.includes("NODE_PROOF_681")) return { text: "NODE_PROOF_681" };
  if (prompt.includes("word I asked you to remember")) {
    const sawWord = messages
      .slice(0, userIndex)
      .some((message) =>
        JSON.stringify(message.content).includes("NODE_PROOF_681"),
      );
    return {
      text: sawWord ? "NODE_PROOF_681" : "Missing word in session history",
    };
  }
  return { text: "OpenCode lifecycle fixture" };
}

export const openCodeTestModel = "fixture/lifecycle";

export async function startOpenCodeTestProvider() {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += chunk;
      const { model, messages } = JSON.parse(body) as {
        model: string;
        messages: ChatMessage[];
      };
      if (model === "unavailable") {
        response.writeHead(400, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            error: { message: "Fixture provider rejected this model" },
          }),
        );
        return;
      }
      const result = runScript(messages);
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const fields = { id, object: "chat.completion.chunk", created: 1, model };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const write = (delta: object, finish_reason: string | null) => {
        const usage = finish_reason
          ? { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }
          : undefined;
        response.write(
          `data: ${JSON.stringify({ ...fields, choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`,
        );
      };
      write({ role: "assistant" }, null);
      if (result.name) {
        write(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${crypto.randomUUID()}`,
                type: "function",
                function: {
                  name: result.name,
                  arguments: JSON.stringify(result.args),
                },
              },
            ],
          },
          null,
        );
      } else {
        write({ content: result.text }, null);
      }
      write({}, result.name ? "tool_calls" : "stop");
      response.end("data: [DONE]\n\n");
    } catch (error) {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test provider address");
  return {
    config: {
      model: openCodeTestModel,
      small_model: openCodeTestModel,
      enabled_providers: ["fixture"],
      provider: {
        fixture: {
          npm: "@ai-sdk/openai-compatible",
          options: {
            baseURL: `http://127.0.0.1:${address.port}/v1`,
            apiKey: "test",
          },
          models: {
            lifecycle: { name: "Lifecycle" },
            unavailable: { name: "Unavailable" },
          },
        },
      },
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
