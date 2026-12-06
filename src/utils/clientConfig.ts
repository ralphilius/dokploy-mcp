import { DEFAULT_REDACTED_FIELDS } from "./redactSensitive.js";

export type ConfigEnv = Readonly<Record<string, unknown>>;

export interface ToolsetConfig {
  enabledTags: string | undefined;
  disabledTags: string | undefined;
  toolPreset: string | undefined;
}

export interface Config {
  dokployUrl: string;
  authToken: string;
  customHeaders: Record<string, string>;
  timeout: number;
  retryAttempts: number;
  retryDelay: number;
  redactEnv: boolean;
  redactFields: string[];
  toolset: ToolsetConfig;
}

const RESERVED_CUSTOM_HEADER_NAMES = new Set(["x-api-key", "content-type", "accept"]);

export function parseCustomHeaders(rawHeaders: string | undefined): Record<string, string> {
  if (rawHeaders === undefined) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeaders);
  } catch (error) {
    throw new Error(
      "Environment variable DOKPLOY_CUSTOM_HEADERS must be valid JSON containing an object of string header names to string values",
      { cause: error },
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "Environment variable DOKPLOY_CUSTOM_HEADERS must be a JSON object of string header names to string values",
    );
  }

  const customHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (name.trim() === "") {
      throw new Error("Environment variable DOKPLOY_CUSTOM_HEADERS contains an empty header name");
    }

    if (RESERVED_CUSTOM_HEADER_NAMES.has(name.toLowerCase())) {
      throw new Error(
        "Environment variable DOKPLOY_CUSTOM_HEADERS cannot override reserved headers x-api-key, content-type, or accept; configure Dokploy authentication with DOKPLOY_API_KEY",
      );
    }

    if (typeof value !== "string") {
      throw new Error(
        "Environment variable DOKPLOY_CUSTOM_HEADERS must contain only string header values",
      );
    }

    customHeaders[name] = value;
  }

  return customHeaders;
}

function readString(env: ConfigEnv, name: string): string | undefined {
  const value = env[name];
  return typeof value === "string" ? value : undefined;
}

export function buildCustomHeaders(env: ConfigEnv): Record<string, string> {
  const headers = parseCustomHeaders(readString(env, "DOKPLOY_CUSTOM_HEADERS"));
  const accessClientId = readString(env, "CF_ACCESS_CLIENT_ID") || undefined;
  const accessClientSecret = readString(env, "CF_ACCESS_CLIENT_SECRET") || undefined;

  if (!accessClientId && !accessClientSecret) {
    return headers;
  }
  if (!accessClientId || !accessClientSecret) {
    throw new Error(
      "Environment variables CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set together",
    );
  }

  const accessHeaderNames = new Set(["cf-access-client-id", "cf-access-client-secret"]);
  for (const name of Object.keys(headers)) {
    if (accessHeaderNames.has(name.toLowerCase())) delete headers[name];
  }
  headers["CF-Access-Client-Id"] = accessClientId;
  headers["CF-Access-Client-Secret"] = accessClientSecret;
  return headers;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: ConfigEnv): Config {
  const dokployUrl = readString(env, "DOKPLOY_URL");
  const authToken = readString(env, "DOKPLOY_API_KEY");

  if (!dokployUrl) {
    throw new Error("Environment variable DOKPLOY_URL is not defined");
  }
  if (!authToken) {
    throw new Error("Environment variable DOKPLOY_API_KEY is not defined");
  }

  const redactEnv = parseBoolean(readString(env, "DOKPLOY_REDACT_ENV"), true);
  const parsedFields =
    readString(env, "DOKPLOY_REDACT_FIELDS")
      ?.split(",")
      .map((f) => f.trim())
      .filter((f) => f.length > 0) ?? [];
  const redactFields = parsedFields.length > 0 ? parsedFields : DEFAULT_REDACTED_FIELDS;

  return {
    dokployUrl,
    authToken,
    customHeaders: buildCustomHeaders(env),
    timeout: parsePositiveInteger(readString(env, "DOKPLOY_TIMEOUT"), 30000),
    retryAttempts: parseInt(readString(env, "DOKPLOY_RETRY_ATTEMPTS") || "3", 10),
    retryDelay: parseInt(readString(env, "DOKPLOY_RETRY_DELAY") || "1000", 10),
    redactEnv,
    redactFields,
    toolset: {
      enabledTags: readString(env, "DOKPLOY_ENABLED_TAGS"),
      disabledTags: readString(env, "DOKPLOY_DISABLED_TAGS"),
      toolPreset: readString(env, "DOKPLOY_TOOL_PRESET"),
    },
  };
}

let nodeConfig: Config | null = null;

export function getClientConfig(): Config {
  if (!nodeConfig) {
    nodeConfig = loadConfig(process.env);
  }
  return nodeConfig;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return fallback;
}
