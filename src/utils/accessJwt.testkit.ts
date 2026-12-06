export interface TestAccessKey {
  publicJwk: JsonWebKey & { kid: string };
  sign(claims: Record<string, unknown>): Promise<string>;
  signRaw(payloadJson: string): Promise<string>;
}

function base64Url(bytes: Uint8Array | string): string {
  const binary =
    typeof bytes === "string" ? bytes : Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(binary).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function createAccessKey(kid: string): Promise<TestAccessKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid,
    alg: "RS256",
    use: "sig",
  };

  return {
    publicJwk,
    sign(claims) {
      return this.signRaw(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...claims }));
    },
    async signRaw(payloadJson) {
      const header = base64Url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
      const payload = base64Url(payloadJson);
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      );
      return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
    },
  };
}
