import type { McpHttpHandler } from "@modelcontextprotocol/server";

const PROTOCOL_VERSION = "2026-07-28";

/** The client capabilities a raw request declares */
export type Capabilities = Record<string, unknown>;

export const TASKS_CAPABILITIES: Capabilities = {
  extensions: { "io.modelcontextprotocol/tasks": {} },
};

export interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

let nextId = 1;

/**
 * One JSON-RPC request on protocol 2026-07-28 straight through the SDK's
 * fetch handler, for what the stock `Client` can't read (a task result).
 * `capabilities` go in the request's `_meta` envelope, as a modern client
 * sends them on every request.
 */
export async function rawRequest(
  handler: McpHttpHandler,
  method: string,
  params: Record<string, unknown>,
  capabilities: Capabilities = {},
): Promise<RpcResponse> {
  const name =
    typeof params.name === "string"
      ? params.name
      : typeof params.taskId === "string"
        ? params.taskId
        : undefined;
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": capabilities,
        "io.modelcontextprotocol/clientInfo": {
          name: "raw",
          version: "1",
        },
      },
    },
  };
  const response = await handler.fetch(
    new Request("http://test.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        ...(name === undefined ? {} : { "mcp-name": name }),
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes(
    "text/event-stream",
  )
    ? (text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .filter((line) => line.length > 0)
        .pop() ?? "{}")
    : text;
  return JSON.parse(json) as RpcResponse;
}
