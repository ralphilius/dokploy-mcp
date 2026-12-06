import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AccessJwtError, normalizeTeamDomain, verifyAccessJwt } from "./accessJwt.js";
import { createAccessKey, type TestAccessKey } from "./accessJwt.testkit.js";

const AUD = "test-aud-tag";
let key: TestAccessKey;
let otherKey: TestAccessKey;
let team = 0;

function nextTeam() {
  team += 1;
  return `team${team}.cloudflareaccess.com`;
}

beforeAll(async () => {
  key = await createAccessKey("kid-1");
  otherKey = await createAccessKey("kid-1");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubCerts(...keys: TestAccessKey[]) {
  const certsFetch = vi.fn<typeof fetch>(async () =>
    Response.json({ keys: keys.map((k) => k.publicJwk) }),
  );
  vi.stubGlobal("fetch", certsFetch);
  return certsFetch;
}

describe("verifyAccessJwt", () => {
  it("accepts a valid token and caches the signing keys", async () => {
    const teamDomain = nextTeam();
    const certsFetch = stubCerts(key);
    const token = await key.sign({ aud: [AUD], iss: `https://${teamDomain}` });

    await expect(verifyAccessJwt(token, { teamDomain, audience: AUD })).resolves.toMatchObject({
      aud: [AUD],
    });
    await verifyAccessJwt(token, { teamDomain: `https://${teamDomain}/`, audience: AUD });

    expect(certsFetch).toHaveBeenCalledTimes(1);
    expect(certsFetch.mock.calls[0]![0]).toBe(`https://${teamDomain}/cdn-cgi/access/certs`);
  });

  it.each([
    ["a wrong audience", { aud: ["other-aud"] }],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 120 }],
    ["a token without exp", { exp: undefined }],
    ["a token that is not valid yet", { nbf: Math.floor(Date.now() / 1000) + 600 }],
    ["a token from another issuer", { iss: "https://evil.cloudflareaccess.com" }],
  ])("rejects %s", async (_label, claims) => {
    const teamDomain = nextTeam();
    stubCerts(key);
    const token = await key.sign({ aud: [AUD], ...claims });

    await expect(verifyAccessJwt(token, { teamDomain, audience: AUD })).rejects.toBeInstanceOf(
      AccessJwtError,
    );
  });

  it("rejects a signed token whose exp overflows to Infinity", async () => {
    const teamDomain = nextTeam();
    stubCerts(key);
    const token = await key.signRaw('{"aud":["' + AUD + '"],"exp":1e309}');

    await expect(verifyAccessJwt(token, { teamDomain, audience: AUD })).rejects.toThrow(
      "Token expired",
    );
  });

  it("rejects a token signed by another key with the same kid", async () => {
    const teamDomain = nextTeam();
    stubCerts(key);
    const token = await otherKey.sign({ aud: [AUD] });

    await expect(verifyAccessJwt(token, { teamDomain, audience: AUD })).rejects.toThrow(
      "Invalid signature",
    );
  });

  it("rejects tampered payloads, unknown kids, other algorithms and garbage", async () => {
    const teamDomain = nextTeam();
    stubCerts(key);
    const token = await key.sign({ aud: [AUD] });
    const [header, , signature] = token.split(".");
    const forgedPayload = btoa(JSON.stringify({ aud: [AUD], exp: 9999999999 }))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const noneHeader = btoa(JSON.stringify({ alg: "none", kid: "kid-1" })).replace(/=+$/, "");
    const unknownKid = await (await createAccessKey("kid-unknown")).sign({ aud: [AUD] });

    for (const bad of [
      `${header}.${forgedPayload}.${signature}`,
      `${noneHeader}.${token.split(".")[1]}.`,
      unknownKid,
      "not-a-jwt",
      "a.b.c",
    ]) {
      await expect(verifyAccessJwt(bad, { teamDomain, audience: AUD })).rejects.toBeInstanceOf(
        AccessJwtError,
      );
    }
  });
});

describe("normalizeTeamDomain", () => {
  it("strips scheme and trailing slashes", () => {
    expect(normalizeTeamDomain(" https://Team.cloudflareaccess.com/ ")).toBe(
      "team.cloudflareaccess.com",
    );
  });
});
