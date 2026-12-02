import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { AppError, requireCondition } from "./errors.js";

export async function askFabricAgent(workspaceId: string, agentId: string, token: string, question: string) {
  const endpoint = new URL(`https://api.fabric.microsoft.com/v1/mcp/workspaces/${workspaceId}/dataagents/${agentId}/agent`);
  const deadline = AbortSignal.timeout(120_000);
  const client = new Client({ name: "pbi-tenant-metadata-chat", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requireCondition(url.href === endpoint.href, 502, "AgentEndpointChanged", "Unexpected agent endpoint. Credentials were not forwarded.");
      const response = await fetch(input, { ...init, redirect: "error",
        signal: AbortSignal.any([deadline, ...(init?.method === "DELETE" ? [AbortSignal.timeout(3000)] : []),
          ...(init?.signal ? [init.signal] : [])]) });
      if (!response.ok || !response.body) return response;
      let bytes = 0;
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 1_000_000) throw new AppError(502, "AgentResponseTooLarge", "The agent response was too large. Narrow the question.");
          controller.enqueue(chunk);
        },
      })), { status: response.status, headers: response.headers });
    },
  });
  try {
    await client.connect(transport, { timeout: 15_000, signal: deadline });
    const tools = await client.listTools(undefined, { timeout: 15_000, signal: deadline });
    requireCondition(tools.tools.length === 1 && !tools.nextCursor, 502, "AgentToolsChanged",
      "The configured agent must expose exactly one question tool.");
    const tool = tools.tools[0]!, properties = Object.entries(tool.inputSchema.properties ?? {});
    requireCondition(properties.length === 1 && (properties[0]![1] as { type?: string }).type === "string",
      502, "AgentToolsChanged", "The agent question schema changed. Review the integration.");
    const result = await client.callTool({ name: tool.name, arguments: { [properties[0]![0]]: question } },
      undefined, { timeout: 90_000, signal: deadline });
    requireCondition(!result.isError, 502, "AgentQueryFailed", "The data agent could not answer. Check its publication, source permissions and configuration.");
    const blocks = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(result.content);
    const text = blocks.flatMap(block => block.type === "text" && block.text ? [block.text] : []).join("\n").trim();
    requireCondition(text && text.length <= 20_000, 502, "AgentResponseInvalid",
      "The agent returned an empty or oversized answer. Narrow the question.");
    return text;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, "AgentUnavailable",
      "The Fabric data agent could not complete this request. It may have been submitted; it will not be replayed automatically.");
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}
