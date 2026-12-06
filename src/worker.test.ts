import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatedTools } from "./generated/tools.js";
import worker, { type Env } from "./worker.js";

const AUTH_TOKEN = "test-mcp-token";
const BASE_URL = "https://mcp.example.workers.dev";

const baseEnv: Env = {
  DOKPLOY_URL: "https://dokploy.example.com",
  DOKPLOY_API_KEY: "test-dokploy-key",
  MCP_AUTH_TOKEN: AUTH_TOKEN,
};

const dokployFetch = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", dokployFetch);
});

afterEach(() => {
  dokployFetch.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mcpRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const listToolsBody = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

async function connectClient(env: Env) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } },
    fetch: (input, init) => worker.fetch(new Request(input, init), env),
  });
  const client = new Client({ name: "worker-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

describe("worker auth", () => {
  it("serves an unauthenticated health check without details", async () => {
    for (const path of ["/", "/health"]) {
      const response = await worker.fetch(new Request(`${BASE_URL}${path}`), baseEnv);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    }
  });

  it("rejects requests without a bearer token", async () => {
    const response = await worker.fetch(mcpRequest(listToolsBody), baseEnv);

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="dokploy-mcp"');
    expect(dokployFetch).not.toHaveBeenCalled();
  });

  it("rejects a wrong bearer token", async () => {
    for (const authorization of [
      "Bearer wrong-token",
      `Bearer ${AUTH_TOKEN}x`,
      `Basic ${AUTH_TOKEN}`,
      AUTH_TOKEN,
    ]) {
      const response = await worker.fetch(
        mcpRequest(listToolsBody, { Authorization: authorization }),
        baseEnv,
      );
      expect(response.status, authorization).toBe(401);
      expect(response.headers.get("WWW-Authenticate"), authorization).toMatch(/^Bearer realm=/);
    }
  });

  it("rejects oversized bearer tokens before hashing them", async () => {
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { Authorization: `Bearer ${"x".repeat(8193)}` }),
      baseEnv,
    );

    expect(response.status).toBe(401);
    expect(digestSpy).not.toHaveBeenCalled();
  });

  it("fails closed when MCP_AUTH_TOKEN is unset or empty", async () => {
    for (const token of [undefined, ""]) {
      const env: Env = { ...baseEnv, MCP_AUTH_TOKEN: token };
      for (const headers of [
        {},
        { Authorization: "Bearer " },
        { Authorization: "Bearer anything" },
      ]) {
        const response = await worker.fetch(mcpRequest(listToolsBody, headers), env);
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer realm=/);
      }
    }
  });

  it("accepts the right bearer token", async () => {
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { Authorization: `Bearer ${AUTH_TOKEN}` }),
      baseEnv,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: unknown[] } };
    expect(body.result.tools).toHaveLength(generatedTools.length);
  });

  it("requires auth on every /mcp method", async () => {
    const response = await worker.fetch(
      new Request(`${BASE_URL}/mcp`, { method: "GET", headers: { Accept: "text/event-stream" } }),
      baseEnv,
    );
    expect(response.status).toBe(401);
  });

  it("returns 405 for GET /mcp because the Worker has no SSE stream", async () => {
    const response = await worker.fetch(
      new Request(`${BASE_URL}/mcp`, {
        method: "GET",
        headers: { Accept: "text/event-stream", Authorization: `Bearer ${AUTH_TOKEN}` },
      }),
      baseEnv,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("returns a generic 500 when Dokploy config is missing", async () => {
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { Authorization: `Bearer ${AUTH_TOKEN}` }),
      { ...baseEnv, DOKPLOY_API_KEY: undefined },
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("DOKPLOY_API_KEY");
  });

  it("returns 404 for unknown paths", async () => {
    const response = await worker.fetch(new Request(`${BASE_URL}/sse`), baseEnv);
    expect(response.status).toBe(404);
  });
});

describe("worker MCP handler", () => {
  it("lists tools filtered by DOKPLOY_ENABLED_TAGS from the Worker env", async () => {
    const client = await connectClient({ ...baseEnv, DOKPLOY_ENABLED_TAGS: "project" });
    const { tools } = await client.listTools();
    await client.close();

    const expected = generatedTools.filter((tool) => tool.tag === "project").map((t) => t.name);
    expect(tools.map((tool) => tool.name).sort()).toEqual([...expected].sort());
    expect(tools[0]?.inputSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  it("calls no-argument tools when arguments are omitted", async () => {
    dokployFetch.mockResolvedValue(Response.json([]));
    const client = await connectClient(baseEnv);

    const result = await client.callTool({ name: "project-all" });
    await client.close();

    expect(dokployFetch).toHaveBeenCalledTimes(1);
    expect(dokployFetch.mock.calls[0]![0]).toBe("https://dokploy.example.com/api/project.all");
    expect(result.isError).toBeFalsy();
  });

  it("calls a tool against Dokploy with the API key and redacts secrets", async () => {
    dokployFetch.mockResolvedValue(
      Response.json({ projectId: "p1", name: "demo", env: "SECRET=1", databasePassword: "pw" }),
    );
    const client = await connectClient(baseEnv);

    const result = await client.callTool({
      name: "project-one",
      arguments: { projectId: "p1" },
    });
    await client.close();

    expect(dokployFetch).toHaveBeenCalledTimes(1);
    const [url, init] = dokployFetch.mock.calls[0]!;
    expect(url).toBe("https://dokploy.example.com/api/project.one?projectId=p1");
    expect(init?.method).toBe("GET");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("test-dokploy-key");

    expect(result.isError).toBeFalsy();
    const content = result.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)).toEqual({
      success: true,
      message: "project-one completed successfully",
      data: { projectId: "p1", name: "demo", env: "[REDACTED]", databasePassword: "[REDACTED]" },
    });
  });

  it("surfaces Dokploy error messages from tool calls", async () => {
    dokployFetch.mockResolvedValue(
      Response.json(
        {
          message: "Input validation failed",
          code: "BAD_REQUEST",
          issues: [{ message: "Bad name" }],
        },
        { status: 400 },
      ),
    );
    const client = await connectClient(baseEnv);

    const result = await client.callTool({
      name: "project-create",
      arguments: { name: "x" },
    });
    await client.close();

    const [, init] = dokployFetch.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ name: "x" }));
    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)).toEqual({ success: false, error: "Bad name" });
  });

  it("returns tool errors for unknown tools and invalid arguments without calling Dokploy", async () => {
    const client = await connectClient(baseEnv);

    const unknown = await client.callTool({ name: "nope-missing", arguments: {} });
    const invalid = await client.callTool({ name: "project-one", arguments: {} });
    await client.close();

    expect(unknown.isError).toBe(true);
    expect((unknown.content as { text: string }[])[0]?.text).toBe(
      "MCP error -32602: Tool nope-missing not found",
    );
    expect(invalid.isError).toBe(true);
    expect((invalid.content as { text: string }[])[0]?.text).toMatch(
      /^MCP error -32602: Input validation error: Invalid arguments for tool project-one/,
    );
    expect(dokployFetch).not.toHaveBeenCalled();
  });

  it("sends the Access service token and reports Access rejections clearly", async () => {
    dokployFetch.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/paas" },
      }),
    );
    const client = await connectClient({
      ...baseEnv,
      CF_ACCESS_CLIENT_ID: "id.access",
      CF_ACCESS_CLIENT_SECRET: "access-secret",
    });

    const result = await client.callTool({ name: "project-all", arguments: {} });
    await client.close();

    const [, init] = dokployFetch.mock.calls[0]!;
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toMatchObject({
      "CF-Access-Client-Id": "id.access",
      "CF-Access-Client-Secret": "access-secret",
      "x-api-key": "test-dokploy-key",
    });
    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)).toEqual({
      success: false,
      error:
        "Cloudflare Access rejected the request: check the service token and the Service Auth policy",
    });
  });
});
