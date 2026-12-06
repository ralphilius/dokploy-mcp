import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./server.js";
import { type Config, loadConfig } from "./utils/clientConfig.js";
import { createLogger } from "./utils/logger.js";

export interface Env {
  DOKPLOY_URL?: string;
  DOKPLOY_API_KEY?: string;
  MCP_AUTH_TOKEN?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  [key: string]: unknown;
}

const MCP_PATH = "/mcp";
const AUTH_REALM = "dokploy-mcp";
const MAX_BEARER_TOKEN_LENGTH = 8192;

const logger = createLogger("MCP-Worker");
const encoder = new TextEncoder();

const jsonrpcError = (status: number, code: number, message: string, headers?: HeadersInit) =>
  Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: headers ?? {} },
  );

function unauthorized(error?: "invalid_token"): Response {
  const challenge = error
    ? `Bearer realm="${AUTH_REALM}", error="${error}"`
    : `Bearer realm="${AUTH_REALM}"`;
  return jsonrpcError(401, -32001, "Unauthorized", { "WWW-Authenticate": challenge });
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

function readBearerToken(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  if (header === null || header.length > MAX_BEARER_TOKEN_LENGTH + 16) {
    return undefined;
  }
  const token = header.match(/^Bearer[ \t]+(\S+)[ \t]*$/i)?.[1];
  return token !== undefined && token.length <= MAX_BEARER_TOKEN_LENGTH ? token : undefined;
}

async function authenticate(request: Request, env: Env): Promise<Response | undefined> {
  const expected = typeof env.MCP_AUTH_TOKEN === "string" ? env.MCP_AUTH_TOKEN : "";
  const provided = readBearerToken(request);

  if (expected === "") {
    logger.error("MCP_AUTH_TOKEN is not set; refusing request");
    return provided === undefined ? unauthorized() : unauthorized("invalid_token");
  }
  if (provided === undefined) {
    return unauthorized();
  }
  if (!(await timingSafeEqualStrings(provided, expected))) {
    return unauthorized("invalid_token");
  }
  return undefined;
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonrpcError(405, -32000, "Method not allowed", { Allow: "POST" });
  }

  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    logger.error("Invalid Worker configuration", {
      error: error instanceof Error ? error.message : String(error),
    });
    return jsonrpcError(500, -32603, "Internal server error");
  }

  const server = createServer(config);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (error) {
    logger.error("Error handling MCP request", {
      error: error instanceof Error ? error.message : String(error),
    });
    return jsonrpcError(500, -32603, "Internal server error");
  } finally {
    await server.close().catch(() => {});
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      const denied = await authenticate(request, env);
      if (denied) return denied;
      return handleMcp(request, env);
    }

    if ((pathname === "/" || pathname === "/health") && request.method === "GET") {
      return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    }

    return new Response("Not found", { status: 404 });
  },
};
