import type { Config } from "./clientConfig.js";
import { createLogger } from "./logger.js";

const logger = createLogger("ApiClient");

export type QueryParams = Record<string, unknown>;

export interface ApiResponse<T = unknown> {
  status: number;
  data: T;
}

export interface ApiClient {
  get<T = unknown>(path: string, options?: { params?: QueryParams }): Promise<ApiResponse<T>>;
  post<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type ApiErrorCode =
  | "ERR_BAD_RESPONSE"
  | "ERR_NETWORK"
  | "ECONNABORTED"
  | "ERR_UPSTREAM_REJECTED";

export const UPSTREAM_REJECTED_MESSAGE =
  "Dokploy's host returned a login, block or redirect page instead of an API response: check DOKPLOY_URL and the edge headers in DOKPLOY_CUSTOM_HEADERS";

export class DokployApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number | undefined;
  readonly data: unknown;
  readonly method: string;
  readonly url: string;

  constructor(
    message: string,
    details: { code: ApiErrorCode; method: string; url: string; status?: number; data?: unknown },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "DokployApiError";
    this.code = details.code;
    this.status = details.status;
    this.data = details.data;
    this.method = details.method;
    this.url = details.url;
  }
}

export function createApiClient(config: Config, fetchImpl?: FetchLike): ApiClient {
  const baseURL = `${config.dokployUrl.replace(/\/+$/, "")}/api`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...config.customHeaders,
    "x-api-key": config.authToken,
  };
  const doFetch: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init));

  async function request<T>(
    method: "GET" | "POST",
    path: string,
    params: QueryParams | undefined,
    body: unknown,
  ): Promise<ApiResponse<T>> {
    const url = `${baseURL}${path}${buildQueryString(params)}`;
    const startTime = Date.now();

    logger.debug("Making API request", {
      method,
      url: path,
      baseURL,
      hasData: body !== undefined,
    });

    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeout),
      });
    } catch (error) {
      throw toRequestError(error, method, path, config.timeout);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw toRequestError(error, method, path, config.timeout);
    }

    if (isUpstreamRejection(response, text, url)) {
      const error = new DokployApiError(UPSTREAM_REJECTED_MESSAGE, {
        code: "ERR_UPSTREAM_REJECTED",
        method,
        url: path,
        status: response.status,
      });
      logger.error("Upstream returned a login, block or redirect page", {
        method,
        url: path,
        status: response.status,
      });
      throw error;
    }

    let data: unknown;
    try {
      data = parseBody(text);
    } catch (error) {
      throw toRequestError(error, method, path, config.timeout);
    }

    if (!response.ok) {
      const error = new DokployApiError(`Request failed with status code ${response.status}`, {
        code: "ERR_BAD_RESPONSE",
        method,
        url: path,
        status: response.status,
        data,
      });
      logServerError(error);
      throw error;
    }

    logger.info("API request completed", {
      method,
      url: path,
      status: response.status,
      duration: `${Date.now() - startTime}ms`,
    });

    return { status: response.status, data: data as T };
  }

  return {
    get: (path, options) => request("GET", path, options?.params, undefined),
    post: (path, body) => request("POST", path, undefined, body ?? undefined),
  };
}

const LOGIN_PATH_PATTERN = /\/cdn-cgi\/access\/|\/(login|signin|sign-in)\b/i;

function isUpstreamRejection(response: Response, body: string, requestUrl: string): boolean {
  if (response.status >= 300 && response.status < 400) return true;
  if (response.status !== 401 && response.status !== 403) return false;

  const location = response.headers.get("Location");
  if (location) {
    try {
      const target = new URL(location, requestUrl);
      if (target.hostname.endsWith(".cloudflareaccess.com")) return true;
      if (LOGIN_PATH_PATTERN.test(target.pathname)) return true;
    } catch {
      return false;
    }
  }

  const contentType = response.headers.get("Content-Type") ?? "";
  return contentType.includes("text/html") || /^\s*<(!doctype|html)/i.test(body);
}

function buildQueryString(params: QueryParams | undefined): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) search.append(`${key}[]`, serializeParam(item));
      }
    } else {
      search.append(key, serializeParam(value));
    }
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

function serializeParam(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function parseBody(text: string): unknown {
  if (text === "") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toRequestError(
  error: unknown,
  method: string,
  url: string,
  timeout: number,
): DokployApiError {
  const name = error instanceof Error ? error.name : undefined;
  if (name === "TimeoutError" || name === "AbortError") {
    logger.error("Network error - Request failed", {
      method,
      url,
      timeout,
      error: "No response received from server",
    });
    return new DokployApiError(
      `timeout of ${timeout}ms exceeded`,
      { code: "ECONNABORTED", method, url },
      { cause: error },
    );
  }

  if (error instanceof TypeError) {
    logger.error("Network error - Request failed", {
      method,
      url,
      timeout,
      error: "No response received from server",
    });
    return new DokployApiError(
      error.message || "Network Error",
      { code: "ERR_NETWORK", method, url },
      { cause: error },
    );
  }

  const message = error instanceof Error ? error.message : String(error);
  logger.error("Unknown error occurred", {
    error: message,
    stack: error instanceof Error ? error.stack : undefined,
  });
  return new DokployApiError(message, { code: "ERR_NETWORK", method, url }, { cause: error });
}

function logServerError(error: DokployApiError): void {
  const data = error.data as { message?: unknown; error?: unknown; errors?: unknown } | null;
  const errorContext = {
    status: error.status,
    method: error.method,
    url: error.url,
    message: data?.message || data?.error || "Unknown server error",
  };

  switch (error.status) {
    case 401:
      logger.error("Authentication failed - Invalid or expired API key", errorContext);
      break;
    case 403:
      logger.error("Access forbidden - Insufficient permissions", errorContext);
      break;
    case 404:
      logger.error("Resource not found", errorContext);
      break;
    case 422:
      logger.error("Validation error", {
        ...errorContext,
        errors: data?.errors,
      });
      break;
    case 500:
      logger.error("Internal server error", errorContext);
      break;
    default:
      logger.error(`Server error (${error.status})`, errorContext);
  }
}
