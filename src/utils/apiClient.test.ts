import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiClient,
  DokployApiError,
  type FetchLike,
  UPSTREAM_REJECTED_MESSAGE,
} from "./apiClient.js";
import { loadConfig } from "./clientConfig.js";

const config = loadConfig({
  DOKPLOY_URL: "https://dokploy.example.com/",
  DOKPLOY_API_KEY: "test-api-key",
  DOKPLOY_CUSTOM_HEADERS: JSON.stringify({ "CF-Access-Client-Id": "client-id" }),
  DOKPLOY_TIMEOUT: "50",
});

function mockFetch(response: () => Response | Promise<Response>) {
  return vi.fn<FetchLike>(async () => response());
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createApiClient", () => {
  it("sends GET requests with query params and auth headers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = mockFetch(() => Response.json({ projectId: "p1" }));
    const client = createApiClient(config, fetchImpl);

    const response = await client.get("/project.one", {
      params: { projectId: "p1", limit: 5, skip: undefined, flag: null },
    });

    expect(response).toEqual({ status: 200, data: { projectId: "p1" } });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://dokploy.example.com/api/project.one?projectId=p1&limit=5");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Accept: "application/json",
      "CF-Access-Client-Id": "client-id",
      "x-api-key": "test-api-key",
    });
  });

  it("sends POST requests with a JSON body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = mockFetch(() => new Response("", { status: 200 }));
    const client = createApiClient(config, fetchImpl);

    const response = await client.post("/project.create", { name: "demo" });

    expect(response).toEqual({ status: 200, data: "" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://dokploy.example.com/api/project.create");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ name: "demo" }));
  });

  it("omits the POST body when body is omitted or null", async () => {
    const fetchImpl = mockFetch(() => new Response("", { status: 200 }));
    const client = createApiClient(config, fetchImpl);

    await client.post("/project.create");
    await client.post("/project.create", null);

    expect(fetchImpl.mock.calls[0]![1].body).toBeUndefined();
    expect(fetchImpl.mock.calls[1]![1].body).toBeUndefined();
  });

  it("rejects non-2xx responses with status and parsed body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { message: "Project not found", code: "NOT_FOUND" };
    const client = createApiClient(
      config,
      mockFetch(() => Response.json(body, { status: 404 })),
    );

    const error = await client.post("/project.one", {}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DokployApiError);
    expect(error).toMatchObject({
      message: "Request failed with status code 404",
      code: "ERR_BAD_RESPONSE",
      status: 404,
      data: body,
    });
  });

  it("maps timeouts to an ECONNABORTED error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn<FetchLike>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const client = createApiClient(config, fetchImpl);

    const error = await client.get("/project.all").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DokployApiError);
    expect(error).toMatchObject({ message: "timeout of 50ms exceeded", code: "ECONNABORTED" });
  });

  it("maps fetch failures to a network error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = createApiClient(
      config,
      vi.fn<FetchLike>(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    const error = await client.get("/project.all").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DokployApiError);
    expect(error).toMatchObject({
      message: "fetch failed",
      code: "ERR_NETWORK",
      status: undefined,
    });
  });

  it("does not follow redirects", async () => {
    const fetchImpl = mockFetch(() => Response.json({}));
    await createApiClient(config, fetchImpl).get("/project.all");

    expect(fetchImpl.mock.calls[0]![1].redirect).toBe("manual");
  });

  it.each([
    [
      "a redirect to the Access login",
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/paas" },
        }),
    ],
    [
      "a redirect to a login page",
      () => new Response(null, { status: 302, headers: { Location: "/login?next=/api" } }),
    ],
    [
      "any other redirect",
      () => new Response(null, { status: 301, headers: { Location: "https://example.com/" } }),
    ],
    [
      "a 403 WAF block page",
      () =>
        new Response("<!DOCTYPE html><title>Attention Required! | Cloudflare</title>", {
          status: 403,
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        }),
    ],
    [
      "a 403 Access HTML page",
      () =>
        new Response("<html><title>Forbidden</title>Cloudflare Access</html>", {
          status: 403,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    ],
  ])("turns %s into an upstream rejection error", async (_label, response) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = createApiClient(config, mockFetch(response));

    const error = await client.get("/project.all").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DokployApiError);
    expect(error).toMatchObject({
      message: UPSTREAM_REJECTED_MESSAGE,
      code: "ERR_UPSTREAM_REJECTED",
      data: undefined,
    });
  });

  it("keeps Dokploy's own 401 JSON errors as API errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = createApiClient(
      config,
      mockFetch(() => Response.json({ message: "Unauthorized" }, { status: 401 })),
    );

    const error = await client.get("/project.all").catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "ERR_BAD_RESPONSE", status: 401 });
  });
});
