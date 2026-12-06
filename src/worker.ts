import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./server.js";
import { AccessJwtError, verifyAccessJwt } from "./utils/accessJwt.js";
import { type Config, loadConfig } from "./utils/clientConfig.js";
import { createLogger } from "./utils/logger.js";

export interface Env {
  DOKPLOY_URL?: string;
  MCP_AUTH_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  [key: string]: unknown;
}

interface ClientCredentials {
  apiKey: string;
  accessClientId: string | undefined;
  accessClientSecret: string | undefined;
}

const MCP_PATH = "/mcp";
const AUTH_REALM = "dokploy-mcp";
const MAX_BEARER_TOKEN_LENGTH = 8192;
const MAX_CREDENTIAL_HEADER_LENGTH = 8192;
const MAX_ACCESS_JWT_LENGTH = 8192;

export const DOKPLOY_API_KEY_HEADER = "X-Dokploy-Api-Key";
export const CF_ACCESS_CLIENT_ID_HEADER = "CF-Access-Client-Id";
export const CF_ACCESS_CLIENT_SECRET_HEADER = "CF-Access-Client-Secret";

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
  if (expected === "") {
    return undefined;
  }

  const provided = readBearerToken(request);
  if (provided === undefined) {
    return unauthorized();
  }
  if (!(await timingSafeEqualStrings(provided, expected))) {
    return unauthorized("invalid_token");
  }
  return undefined;
}

async function verifyAccess(request: Request, env: Env): Promise<Response | undefined> {
  const teamDomain =
    typeof env.ACCESS_TEAM_DOMAIN === "string" ? env.ACCESS_TEAM_DOMAIN.trim() : "";
  const audience = typeof env.ACCESS_AUD === "string" ? env.ACCESS_AUD.trim() : "";
  if (teamDomain === "" && audience === "") {
    return undefined;
  }
  if (teamDomain === "" || audience === "") {
    logger.error("ACCESS_TEAM_DOMAIN and ACCESS_AUD must be set together; refusing request");
    return jsonrpcError(500, -32603, "Internal server error");
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) {
    return jsonrpcError(403, -32001, "Forbidden: missing Cloudflare Access token");
  }
  if (token.length > MAX_ACCESS_JWT_LENGTH) {
    return jsonrpcError(403, -32001, "Forbidden: invalid Cloudflare Access token");
  }
  try {
    await verifyAccessJwt(token, { teamDomain, audience });
    return undefined;
  } catch (error) {
    if (!(error instanceof AccessJwtError)) {
      logger.error("Cloudflare Access token verification failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return jsonrpcError(403, -32001, "Forbidden: invalid Cloudflare Access token");
  }
}

function readCredentialHeader(request: Request, name: string): string | undefined {
  const value = request.headers.get(name)?.trim();
  return value && value.length <= MAX_CREDENTIAL_HEADER_LENGTH ? value : undefined;
}

function readClientCredentials(request: Request): ClientCredentials | Response {
  const apiKey = readCredentialHeader(request, DOKPLOY_API_KEY_HEADER);
  if (apiKey === undefined) {
    return jsonrpcError(
      401,
      -32001,
      `Missing ${DOKPLOY_API_KEY_HEADER} header: send your Dokploy API key with every request`,
      { "WWW-Authenticate": `ApiKey realm="${AUTH_REALM}", header="${DOKPLOY_API_KEY_HEADER}"` },
    );
  }

  const accessClientId = readCredentialHeader(request, CF_ACCESS_CLIENT_ID_HEADER);
  const accessClientSecret = readCredentialHeader(request, CF_ACCESS_CLIENT_SECRET_HEADER);
  if ((accessClientId === undefined) !== (accessClientSecret === undefined)) {
    return jsonrpcError(
      400,
      -32602,
      `Send both ${CF_ACCESS_CLIENT_ID_HEADER} and ${CF_ACCESS_CLIENT_SECRET_HEADER}, or neither`,
    );
  }

  return { apiKey, accessClientId, accessClientSecret };
}

function buildRequestEnv(env: Env, credentials: ClientCredentials): Record<string, unknown> {
  return {
    ...env,
    MCP_AUTH_TOKEN: undefined,
    DOKPLOY_API_KEY: credentials.apiKey,
    CF_ACCESS_CLIENT_ID: credentials.accessClientId,
    CF_ACCESS_CLIENT_SECRET: credentials.accessClientSecret,
  };
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonrpcError(405, -32000, "Method not allowed", { Allow: "POST" });
  }

  const credentials = readClientCredentials(request);
  if (credentials instanceof Response) {
    return credentials;
  }

  let config: Config;
  try {
    config = loadConfig(buildRequestEnv(env, credentials));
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
      const forbidden = await verifyAccess(request, env);
      if (forbidden) return forbidden;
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
