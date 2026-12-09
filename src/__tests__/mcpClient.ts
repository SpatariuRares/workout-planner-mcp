import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
  type ElicitRequest,
  type ElicitResult,
} from "@modelcontextprotocol/client";
import {
  createWorkoutDataServer,
  type OpenVault,
} from "../WorkoutDataServer";

export interface Connection {
  client: Client;
  /** Every elicitation request the server sent, in order */
  elicitations: ElicitRequest["params"][];
  close(): Promise<void>;
}

export interface ConnectOptions {
  /**
   * Declares form elicitation and answers each form with this. Without it
   * the client declares no elicitation capability.
   */
  answerForm?: (params: ElicitRequest["params"]) => ElicitResult;
  /**
   * `legacy`: a 2025-era client (as most stdio clients are today) over an
   * in-memory pair; the server gets its capabilities from `initialize` and
   * asks through a real `elicitation/create` request
   */
  era?: "modern" | "legacy";
}

/**
 * An MCP client talking to the server in process on protocol 2026-07-28:
 * requests go through the SDK's fetch handler, no socket
 */
export async function connect(
  open: OpenVault,
  options: ConnectOptions = {},
): Promise<Connection> {
  const { answerForm, era = "modern" } = options;
  const capabilities = answerForm ? { elicitation: { form: {} } } : {};
  const elicitations: ElicitRequest["params"][] = [];
  const withForms = (client: Client) => {
    if (!answerForm) return client;
    client.setRequestHandler("elicitation/create", (request) => {
      elicitations.push(request.params);
      return Promise.resolve(answerForm(request.params));
    });
    return client;
  };

  if (era === "legacy") {
    const server = createWorkoutDataServer(open);
    const client = withForms(new Client({ name: "test", version: "1" }, { capabilities }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    return {
      client,
      elicitations,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  const handler = createMcpHandler(() => createWorkoutDataServer(open));
  const client = withForms(
    new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } }, capabilities },
    ),
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  return {
    client,
    elicitations,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}
