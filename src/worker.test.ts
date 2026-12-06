import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { generatedTools } from "./generated/tools.js";
import { createAccessKey } from "./utils/accessJwt.testkit.js";
import worker, { type Env } from "./worker.js";

const AUTH_TOKEN = "test-mcp-token";
const API_KEY = "client-dokploy-key";
const ACCESS_ID = "client-access-id.access";
const ACCESS_SECRET = "client-access-secret";
const BASE_URL = "https://mcp.example.workers.dev";
const ACCESS_REJECTED =
  "Cloudflare Access rejected the request: check the service token and the Service Auth policy";

const baseEnv: Env = {
  DOKPLOY_URL: "https://dokploy.example.com",
  MCP_AUTH_TOKEN: AUTH_TOKEN,
};
const openEnv: Env = { DOKPLOY_URL: "https://dokploy.example.com" };

const authHeaders = { Authorization: `Bearer ${AUTH_TOKEN}`, "X-Dokploy-Api-Key": API_KEY };

const dokployFetch = vi.fn<typeof fetch>();
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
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

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json()) as { error: { message: string } };
  return body.error.message;
}

async function connectClient(env: Env, headers: Record<string, string> = authHeaders) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: { headers },
    fetch: (input, init) => worker.fetch(new Request(input, init), env),
  });
  const client = new Client({ name: "worker-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

function textContent(result: { content?: unknown }): unknown {
  const content = result.content as { type: string; text: string }[];
  return JSON.parse(content[0]!.text);
}

describe("worker routing", () => {
  it("serves an unauthenticated health check without details", async () => {
    for (const path of ["/", "/health"]) {
      const response = await worker.fetch(new Request(`${BASE_URL}${path}`), baseEnv);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    }
  });

  it("returns 404 for unknown paths", async () => {
    const response = await worker.fetch(new Request(`${BASE_URL}/sse`), baseEnv);
    expect(response.status).toBe(404);
  });

  it("returns 405 for GET /mcp because the Worker has no SSE stream", async () => {
    const response = await worker.fetch(
      new Request(`${BASE_URL}/mcp`, {
        method: "GET",
        headers: { Accept: "text/event-stream", ...authHeaders },
      }),
      baseEnv,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("returns a generic 500 when DOKPLOY_URL is missing", async () => {
    const response = await worker.fetch(mcpRequest(listToolsBody, authHeaders), {
      MCP_AUTH_TOKEN: AUTH_TOKEN,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("DOKPLOY_URL");
  });
});

describe("worker auth with MCP_AUTH_TOKEN set", () => {
  it("rejects requests without a bearer token", async () => {
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { "X-Dokploy-Api-Key": API_KEY }),
      baseEnv,
    );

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
        mcpRequest(listToolsBody, { Authorization: authorization, "X-Dokploy-Api-Key": API_KEY }),
        baseEnv,
      );
      expect(response.status, authorization).toBe(401);
      expect(response.headers.get("WWW-Authenticate"), authorization).toMatch(/^Bearer realm=/);
    }
  });

  it("rejects oversized bearer tokens before hashing them", async () => {
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    const response = await worker.fetch(
      mcpRequest(listToolsBody, {
        Authorization: `Bearer ${"x".repeat(8193)}`,
        "X-Dokploy-Api-Key": API_KEY,
      }),
      baseEnv,
    );

    expect(response.status).toBe(401);
    expect(digestSpy).not.toHaveBeenCalled();
  });

  it("requires auth on every /mcp method", async () => {
    const response = await worker.fetch(
      new Request(`${BASE_URL}/mcp`, { method: "GET", headers: { Accept: "text/event-stream" } }),
      baseEnv,
    );
    expect(response.status).toBe(401);
  });

  it("still requires X-Dokploy-Api-Key with the right bearer token", async () => {
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { Authorization: `Bearer ${AUTH_TOKEN}` }),
      baseEnv,
    );

    expect(response.status).toBe(401);
    expect(await errorMessage(response)).toMatch(/^Missing X-Dokploy-Api-Key header/);
  });

  it("accepts the right bearer token with an API key", async () => {
    const response = await worker.fetch(mcpRequest(listToolsBody, authHeaders), baseEnv);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: unknown[] } };
    expect(body.result.tools).toHaveLength(generatedTools.length);
  });
});

describe("worker auth with MCP_AUTH_TOKEN unset", () => {
  it("accepts requests that carry only the Dokploy API key", async () => {
    for (const env of [openEnv, { ...openEnv, MCP_AUTH_TOKEN: "" }]) {
      const response = await worker.fetch(
        mcpRequest(listToolsBody, { "X-Dokploy-Api-Key": API_KEY }),
        env,
      );
      expect(response.status).toBe(200);
    }
  });

  it("rejects requests without X-Dokploy-Api-Key", async () => {
    for (const headers of [{}, { "X-Dokploy-Api-Key": "  " }, { Authorization: "Bearer x" }]) {
      const response = await worker.fetch(mcpRequest(listToolsBody, headers), openEnv);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toMatch(/X-Dokploy-Api-Key/);
      expect(await errorMessage(response)).toMatch(/^Missing X-Dokploy-Api-Key header/);
    }
  });

  it("never falls back to Dokploy or Access credentials in the Worker env", async () => {
    const env: Env = {
      ...openEnv,
      DOKPLOY_API_KEY: "worker-key",
      CF_ACCESS_CLIENT_ID: "worker-id",
      CF_ACCESS_CLIENT_SECRET: "worker-secret",
    };

    const missingKey = await worker.fetch(mcpRequest(listToolsBody), env);
    expect(missingKey.status).toBe(401);

    dokployFetch.mockResolvedValue(Response.json([]));
    const client = await connectClient(env, { "X-Dokploy-Api-Key": API_KEY });
    await client.callTool({ name: "project-all", arguments: {} });
    await client.close();

    const headers = dokployFetch.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(API_KEY);
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain(
      "cf-access-client-id",
    );
  });

  it("rejects only one of the two Access headers", async () => {
    const response = await worker.fetch(
      mcpRequest(listToolsBody, { "X-Dokploy-Api-Key": API_KEY, "CF-Access-Client-Id": ACCESS_ID }),
      openEnv,
    );
    expect(response.status).toBe(400);
    expect(await errorMessage(response)).toMatch(/CF-Access-Client-Secret/);
  });
});

describe("worker Cloudflare Access JWT check", () => {
  const ACCESS_AUD = "worker-access-aud";

  async function accessSetup(teamDomain: string) {
    const key = await createAccessKey("worker-kid");
    dokployFetch.mockImplementation(async (input) =>
      String(input) === `https://${teamDomain}/cdn-cgi/access/certs`
        ? Response.json({ keys: [key.publicJwk] })
        : Response.json([]),
    );
    const env: Env = { ...baseEnv, ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD };
    return { key, env };
  }

  it("rejects requests without Cf-Access-Jwt-Assertion with 403", async () => {
    const { env } = await accessSetup("missing.cloudflareaccess.com");

    const response = await worker.fetch(mcpRequest(listToolsBody, authHeaders), env);

    expect(response.status).toBe(403);
    expect(dokployFetch).not.toHaveBeenCalled();
  });

  it("rejects an invalid or wrong-audience Access token with 403", async () => {
    const { key, env } = await accessSetup("invalid.cloudflareaccess.com");
    const wrongAud = await key.sign({ aud: ["someone-else"] });

    for (const token of ["garbage", wrongAud, `${wrongAud}${"a".repeat(9000)}`]) {
      const response = await worker.fetch(
        mcpRequest(listToolsBody, { ...authHeaders, "Cf-Access-Jwt-Assertion": token }),
        env,
      );
      expect(response.status).toBe(403);
    }
  });

  it("accepts a valid Access token and still applies the bearer and API key checks", async () => {
    const { key, env } = await accessSetup("valid.cloudflareaccess.com");
    const jwt = await key.sign({ aud: [ACCESS_AUD] });

    const ok = await worker.fetch(
      mcpRequest(listToolsBody, { ...authHeaders, "Cf-Access-Jwt-Assertion": jwt }),
      env,
    );
    const noBearer = await worker.fetch(
      mcpRequest(listToolsBody, { "X-Dokploy-Api-Key": API_KEY, "Cf-Access-Jwt-Assertion": jwt }),
      env,
    );

    expect(ok.status).toBe(200);
    expect(noBearer.status).toBe(401);
  });

  it("refuses requests when only one of ACCESS_TEAM_DOMAIN and ACCESS_AUD is set", async () => {
    for (const env of [
      { ...baseEnv, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" },
      { ...baseEnv, ACCESS_AUD },
    ]) {
      const response = await worker.fetch(mcpRequest(listToolsBody, authHeaders), env);
      expect(response.status).toBe(500);
    }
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

  it("forwards the client's credentials to DOKPLOY_URL only and redacts secrets", async () => {
    dokployFetch.mockResolvedValue(
      Response.json({ projectId: "p1", name: "demo", env: "SECRET=1", databasePassword: "pw" }),
    );
    const client = await connectClient(
      { ...baseEnv, DOKPLOY_CUSTOM_HEADERS: JSON.stringify({ "X-Extra": "1" }) },
      {
        ...authHeaders,
        "CF-Access-Client-Id": ACCESS_ID,
        "CF-Access-Client-Secret": ACCESS_SECRET,
        "X-Dokploy-Url": "https://evil.example.com",
      },
    );

    const result = await client.callTool({
      name: "project-one",
      arguments: { projectId: "p1" },
    });
    await client.close();

    expect(dokployFetch).toHaveBeenCalledTimes(1);
    const [url, init] = dokployFetch.mock.calls[0]!;
    expect(url).toBe("https://dokploy.example.com/api/project.one?projectId=p1");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Extra": "1",
      "CF-Access-Client-Id": ACCESS_ID,
      "CF-Access-Client-Secret": ACCESS_SECRET,
      "x-api-key": API_KEY,
    });

    expect(result.isError).toBeFalsy();
    expect(textContent(result)).toEqual({
      success: true,
      message: "project-one completed successfully",
      data: { projectId: "p1", name: "demo", env: "[REDACTED]", databasePassword: "[REDACTED]" },
    });

    const logged = consoleError.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).not.toContain(API_KEY);
    expect(logged).not.toContain(ACCESS_ID);
    expect(logged).not.toContain(ACCESS_SECRET);
    expect(logged).not.toContain(AUTH_TOKEN);
  });

  it("does not keep one request's credentials for the next request", async () => {
    dokployFetch.mockImplementation(async () => Response.json([]));

    for (const key of ["first-key", "second-key"]) {
      const client = await connectClient(openEnv, { "X-Dokploy-Api-Key": key });
      await client.callTool({ name: "project-all", arguments: {} });
      await client.close();
    }

    const keys = dokployFetch.mock.calls.map(
      ([, init]) => (init?.headers as Record<string, string>)["x-api-key"],
    );
    expect(keys).toEqual(["first-key", "second-key"]);
  });

  it("reports Cloudflare Access rejections clearly instead of passing on HTML", async () => {
    for (const response of [
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/paas" },
        }),
      () =>
        new Response("<html>Forbidden - Cloudflare Access</html>", {
          status: 403,
          headers: { "Content-Type": "text/html" },
        }),
    ]) {
      dokployFetch.mockImplementation(async () => response());
      const client = await connectClient(baseEnv, {
        ...authHeaders,
        "CF-Access-Client-Id": ACCESS_ID,
        "CF-Access-Client-Secret": "wrong-secret",
      });

      const result = await client.callTool({ name: "project-all", arguments: {} });
      await client.close();

      expect(result.isError).toBe(true);
      expect(textContent(result)).toEqual({ success: false, error: ACCESS_REJECTED });
    }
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
    expect(textContent(result)).toEqual({ success: false, error: "Bad name" });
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
});
