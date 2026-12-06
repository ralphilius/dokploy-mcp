import { describe, expect, it } from "vitest";
import { DokployApiError } from "./apiClient.js";
import { getServerErrorMessage } from "./apiError.js";

const makeApiError = (data: unknown) =>
  new DokployApiError("Request failed with status code 400", {
    code: "ERR_BAD_RESPONSE",
    method: "POST",
    url: "/user.update",
    status: 400,
    data,
  });

describe("getServerErrorMessage", () => {
  it("returns the server's validation messages", () => {
    const error = makeApiError({
      message: "Input validation failed",
      code: "BAD_REQUEST",
      issues: [
        {
          code: "invalid_format",
          path: ["password"],
          message:
            "Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number and a special character",
        },
      ],
    });

    expect(getServerErrorMessage(error)).toBe(
      "Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number and a special character",
    );
  });

  it("returns the server's error message", () => {
    const error = makeApiError({
      message: "Current password is incorrect",
      code: "BAD_REQUEST",
    });

    expect(getServerErrorMessage(error)).toBe("Current password is incorrect");
  });

  it("ignores a message that is only the error code", () => {
    const error = makeApiError({ message: "FORBIDDEN", code: "FORBIDDEN" });

    expect(getServerErrorMessage(error)).toBeUndefined();
  });

  it("returns undefined when the server sent no message", () => {
    expect(getServerErrorMessage(makeApiError("<html>"))).toBeUndefined();
    expect(getServerErrorMessage(new Error("Network Error"))).toBeUndefined();
  });
});
