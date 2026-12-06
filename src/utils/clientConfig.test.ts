import { describe, expect, it } from "vitest";
import { buildCustomHeaders, loadConfig, parseCustomHeaders } from "./clientConfig.js";

describe("parseCustomHeaders", () => {
  it("returns no custom headers when unset", () => {
    expect(parseCustomHeaders(undefined)).toEqual({});
  });

  it("accepts Cloudflare Access-style headers", () => {
    const headers = parseCustomHeaders(
      JSON.stringify({
        "CF-Access-Client-Id": "client-id-placeholder",
        "CF-Access-Client-Secret": "client-secret-placeholder",
      }),
    );

    expect(headers).toEqual({
      "CF-Access-Client-Id": "client-id-placeholder",
      "CF-Access-Client-Secret": "client-secret-placeholder",
    });
  });

  it("rejects malformed JSON", () => {
    expect(() => parseCustomHeaders("not-json")).toThrow(/must be valid JSON/);
  });

  it("rejects an empty string when configured", () => {
    expect(() => parseCustomHeaders("")).toThrow(/must be valid JSON/);
  });

  it("rejects arrays", () => {
    expect(() => parseCustomHeaders("[]")).toThrow(/must be a JSON object/);
  });

  it("rejects non-object JSON", () => {
    expect(() => parseCustomHeaders('"header-value"')).toThrow(/must be a JSON object/);
  });

  it("rejects non-string values", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "X-Custom-Header": 123 }))).toThrow(
      /only string header values/,
    );
  });

  it("rejects empty header names", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "": "value" }))).toThrow(/empty header name/);
  });

  it("rejects reserved header names case-insensitively", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "X-API-Key": "override" }))).toThrow(
      /cannot override reserved header/,
    );
    expect(() => parseCustomHeaders(JSON.stringify({ "Content-Type": "text/plain" }))).toThrow(
      /cannot override reserved header/,
    );
    expect(() => parseCustomHeaders(JSON.stringify({ ACCEPT: "text/plain" }))).toThrow(
      /cannot override reserved header/,
    );
  });
});

describe("loadConfig", () => {
  const baseEnv = {
    DOKPLOY_URL: "https://dokploy.example.com",
    DOKPLOY_API_KEY: "test-key",
  };

  it("accepts a positive timeout", () => {
    expect(loadConfig({ ...baseEnv, DOKPLOY_TIMEOUT: "50" }).timeout).toBe(50);
  });

  it("falls back to the default timeout for invalid or non-positive values", () => {
    for (const timeout of ["not-a-number", "0", "-100"]) {
      expect(loadConfig({ ...baseEnv, DOKPLOY_TIMEOUT: timeout }).timeout).toBe(30000);
    }
  });
});

describe("getClientConfig", () => {
  it("enables response redaction by default", async () => {
    process.env.DOKPLOY_URL = "https://example.com";
    process.env.DOKPLOY_API_KEY = "test-key";
    delete process.env.DOKPLOY_REDACT_ENV;

    const { getClientConfig } = await import("./clientConfig.js");
    const config = getClientConfig();

    expect(config.redactEnv).toBe(true);
    expect(config.redactFields.length).toBeGreaterThan(0);
  });
});

describe("Cloudflare Access service token", () => {
  const base = { DOKPLOY_URL: "https://dokploy.example.com", DOKPLOY_API_KEY: "key" };

  it("adds CF-Access headers when both secrets are set", () => {
    const config = loadConfig({
      ...base,
      CF_ACCESS_CLIENT_ID: "id.access",
      CF_ACCESS_CLIENT_SECRET: "secret",
    });

    expect(config.customHeaders).toEqual({
      "CF-Access-Client-Id": "id.access",
      "CF-Access-Client-Secret": "secret",
    });
  });

  it("keeps DOKPLOY_CUSTOM_HEADERS and lets the Access secrets replace duplicate headers", () => {
    const headers = buildCustomHeaders({
      DOKPLOY_CUSTOM_HEADERS: JSON.stringify({
        "X-Extra": "1",
        "cf-access-client-id": "old-id",
      }),
      CF_ACCESS_CLIENT_ID: "id.access",
      CF_ACCESS_CLIENT_SECRET: "secret",
    });

    expect(headers).toEqual({
      "X-Extra": "1",
      "CF-Access-Client-Id": "id.access",
      "CF-Access-Client-Secret": "secret",
    });
  });

  it("adds nothing when neither secret is set", () => {
    expect(buildCustomHeaders({})).toEqual({});
  });

  it("rejects only one of the two secrets", () => {
    expect(() => buildCustomHeaders({ CF_ACCESS_CLIENT_ID: "id" })).toThrow(/must be set together/);
    expect(() => buildCustomHeaders({ CF_ACCESS_CLIENT_SECRET: "s" })).toThrow(
      /must be set together/,
    );
  });
});
