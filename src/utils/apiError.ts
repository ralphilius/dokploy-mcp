import { DokployApiError } from "./apiClient.js";

export function getServerErrorMessage(error: unknown): string | undefined {
  if (error instanceof DokployApiError && error.code === "ERR_UPSTREAM_REJECTED") {
    return error.message;
  }
  if (!(error instanceof DokployApiError) || error.status === undefined) {
    return undefined;
  }
  const data = error.data as { issues?: unknown; message?: unknown; code?: unknown } | null;
  const issueMessages: string[] = Array.isArray(data?.issues)
    ? data.issues
        .map((issue: { message?: unknown }) => issue?.message)
        .filter((message: unknown): message is string => typeof message === "string")
    : [];
  if (issueMessages.length > 0) {
    return issueMessages.join("; ");
  }
  return typeof data?.message === "string" && data.message !== data.code ? data.message : undefined;
}
