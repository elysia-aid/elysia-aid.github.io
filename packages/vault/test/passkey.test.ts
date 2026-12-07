import { describe, expect, it } from "vitest";
import { AccountLoginVerifyRequest, AccountRegisterVerifyRequest } from "@elysia-aid/shared";
import { b64u } from "../src/b64.js";
import { authenticationResponseJson, registrationResponseJson, toCreationOptions, toRequestOptions } from "../src/passkey.js";

const salt = new Uint8Array(32).fill(7);
const buf = (...b: number[]) => new Uint8Array(b).buffer;
const SECRET = buf(9, 9, 9, 9);

/** 브라우저 PublicKeyCredential 흉내. PRF 결과(SECRET)를 들고 있다. */
function fakeCred(response: object, attachment: string | null = "platform") {
  return {
    id: b64u(buf(1, 2, 3)),
    rawId: buf(1, 2, 3),
    type: "public-key",
    authenticatorAttachment: attachment,
    response,
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: SECRET } }, credProps: { rk: true } }),
  } as unknown as PublicKeyCredential;
}

describe("account passkey (server options + PRF)", () => {
  it("converts server creation options, forces UV/resident key and asks for PRF with the vault salt", () => {
    const o = toCreationOptions(
      {
        rp: { id: "elysia.land", name: "elysia AID" },
        user: { id: b64u(buf(5, 5)), name: "u", displayName: "u" },
        challenge: b64u(buf(1, 1, 1)),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        excludeCredentials: [{ id: b64u(buf(4)), type: "public-key", transports: ["internal"] }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
        extensions: { credProps: true },
      },
      salt,
    );
    expect(o.rp.id).toBe("elysia.land");
    expect([...(o.user.id as Uint8Array)]).toEqual([5, 5]);
    expect([...(o.challenge as Uint8Array)]).toEqual([1, 1, 1]);
    expect(o.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(o.extensions).toMatchObject({ credProps: true, prf: { eval: { first: salt } } });
    expect([...(o.excludeCredentials![0]!.id as Uint8Array)]).toEqual([4]);
  });

  it("converts request options with rpId and PRF", () => {
    const o = toRequestOptions({ challenge: b64u(buf(2)), rpId: "elysia.land", userVerification: "preferred" }, salt);
    expect(o.rpId).toBe("elysia.land");
    expect(o.userVerification).toBe("required");
    expect(o.allowCredentials).toEqual([]);
    expect(o.extensions).toMatchObject({ prf: { eval: { first: salt } } });
  });

  it("registration response JSON never carries the PRF output and passes the server schema", () => {
    const cred = fakeCred({ clientDataJSON: buf(123, 125), attestationObject: buf(0), getTransports: () => ["internal", "hybrid"] });
    const json = registrationResponseJson(cred);
    expect(json.clientExtensionResults).toEqual({ prf: { enabled: true } });
    expect(JSON.stringify(json)).not.toContain(b64u(SECRET));
    expect(json.authenticatorAttachment).toBe("platform");
    expect(AccountRegisterVerifyRequest.safeParse({ flow_id: "f".repeat(43), response: json, device_name: "Android" }).success).toBe(true);
  });

  it("authentication response JSON never carries the PRF output and passes the server schema", () => {
    const cred = fakeCred({ clientDataJSON: buf(123, 125), authenticatorData: buf(1), signature: buf(2), userHandle: null }, null);
    const json = authenticationResponseJson(cred);
    expect(json.clientExtensionResults).toEqual({ prf: { enabled: true } });
    expect(json.response.userHandle).toBeUndefined();
    expect(json.authenticatorAttachment).toBeUndefined();
    expect(AccountLoginVerifyRequest.safeParse({ flow_id: "f".repeat(43), response: json, device_name: "Android" }).success).toBe(true);
  });
});
