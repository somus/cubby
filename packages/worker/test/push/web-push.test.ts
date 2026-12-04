import { afterEach, describe, expect, test, vi } from "vitest";

import { base64url, decodeBase64url } from "../../src/encoding";
import { importVapidKeys, postPush } from "../../src/push/web-push";
import type { VapidKeys } from "../../src/push/web-push";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const utf8 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(encoder.encode(value));

const ecdhParameters = (publicKey: CryptoKey): SubtleCryptoDeriveKeyAlgorithm =>
  ({
    name: "ECDH",
    public: publicKey,
  }) as unknown as SubtleCryptoDeriveKeyAlgorithm;

const concatenate = (
  ...parts: readonly Uint8Array<ArrayBuffer>[]
): Uint8Array<ArrayBuffer> => {
  const output = new Uint8Array(
    parts.reduce((length, part) => length + part.byteLength, 0)
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
};

const hkdf = async (
  salt: Uint8Array<ArrayBuffer>,
  inputKeyMaterial: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number
): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey(
    "raw",
    inputKeyMaterial,
    "HKDF",
    false,
    ["deriveBits"]
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { hash: "SHA-256", info, name: "HKDF", salt },
      key,
      length * 8
    )
  );
};

const decrypt = async (
  body: Uint8Array<ArrayBuffer>,
  uaPrivateKey: CryptoKey,
  uaPublicKey: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> => {
  const salt = body.slice(0, 16);
  expect(new DataView(body.buffer, 16, 4).getUint32(0)).toBe(4096);
  const publicKeyLength = body[20] ?? 0;
  expect(publicKeyLength).toBe(65);
  const applicationServerPublicKey = body.slice(21, 21 + publicKeyLength);
  const publicKey = await crypto.subtle.importKey(
    "raw",
    applicationServerPublicKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhParameters(publicKey), uaPrivateKey, 256)
  );
  const inputKeyMaterial = await hkdf(
    authSecret,
    sharedSecret,
    concatenate(
      utf8("WebPush: info\0"),
      uaPublicKey,
      applicationServerPublicKey
    ),
    32
  );
  const contentEncryptionKey = await hkdf(
    salt,
    inputKeyMaterial,
    utf8("Content-Encoding: aes128gcm\0"),
    16
  );
  const nonce = await hkdf(
    salt,
    inputKeyMaterial,
    utf8("Content-Encoding: nonce\0"),
    12
  );
  const aesKey = await crypto.subtle.importKey(
    "raw",
    contentEncryptionKey,
    "AES-GCM",
    false,
    ["decrypt"]
  );
  const plaintext = new Uint8Array(
    await crypto.subtle.decrypt(
      { iv: nonce, name: "AES-GCM" },
      aesKey,
      body.slice(21 + publicKeyLength)
    )
  );
  expect(plaintext.at(-1)).toBe(2);
  return plaintext.slice(0, -1);
};

const createVapidKeys = async (): Promise<VapidKeys> => {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  return {
    privateJwk: (await crypto.subtle.exportKey(
      "jwk",
      keyPair.privateKey
    )) as JsonWebKey,
    publicKey: base64url(
      (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer
    ),
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("postPush", () => {
  test("encrypts the payload and signs the request with a verifiable VAPID JWT", async () => {
    const uaKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"]
    )) as CryptoKeyPair;
    const uaPublicKey = new Uint8Array(
      (await crypto.subtle.exportKey("raw", uaKeys.publicKey)) as ArrayBuffer
    );
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const vapid = await createVapidKeys();
    const signingKeys = await importVapidKeys(vapid);
    expect(signingKeys.privateKey.extractable).toBe(false);
    let request: Request | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        request = new Request(input, init);
        return Promise.resolve(new Response(null, { status: 201 }));
      })
    );

    await expect(
      postPush(
        {
          keys: {
            auth: base64url(authSecret),
            p256dh: base64url(uaPublicKey),
          },
          url: "https://push.example.test/send/id",
        },
        { changed: { account: { Email: "1.2" } } },
        signingKeys,
        "mailto:ops@example.test"
      )
    ).resolves.toEqual({ status: 201 });

    expect(request).toBeDefined();
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(request?.headers.get("content-type")).toBe(
      "application/octet-stream"
    );
    expect(request?.headers.get("ttl")).toBe("86400");
    const authorization = request?.headers.get("authorization");
    const match =
      /^vapid t=(?<header>[^.]+)\.(?<claims>[^.]+)\.(?<signature>[^,]+), k=(?<publicKey>.+)$/u.exec(
        authorization ?? ""
      );
    expect(match).not.toBeNull();
    const header = match?.groups?.header;
    const claims = match?.groups?.claims;
    const signature = match?.groups?.signature;
    const publicKeyValue = match?.groups?.publicKey;
    expect(publicKeyValue).toBe(vapid.publicKey);
    expect(JSON.parse(decoder.decode(decodeBase64url(header ?? "")))).toEqual({
      alg: "ES256",
      typ: "JWT",
    });
    const parsedClaims = JSON.parse(
      decoder.decode(decodeBase64url(claims ?? ""))
    ) as { aud: string; exp: number; sub: string };
    expect(parsedClaims).toMatchObject({
      aud: "https://push.example.test",
      sub: "mailto:ops@example.test",
    });
    // The claim was minted moments ago; allow for a second boundary in between.
    const expected = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
    expect(parsedClaims.exp).toBeGreaterThanOrEqual(expected - 1);
    expect(parsedClaims.exp).toBeLessThanOrEqual(expected);
    const vapidPublicKey = await crypto.subtle.importKey(
      "raw",
      decodeBase64url(vapid.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    await expect(
      crypto.subtle.verify(
        { hash: "SHA-256", name: "ECDSA" },
        vapidPublicKey,
        decodeBase64url(signature ?? ""),
        utf8(`${header}.${claims}`)
      )
    ).resolves.toBe(true);
    if (!request) {
      throw new Error("fetch was not called");
    }
    const encrypted = new Uint8Array(await request.arrayBuffer());
    const decrypted = await decrypt(
      encrypted,
      uaKeys.privateKey,
      uaPublicKey,
      authSecret
    );
    expect(JSON.parse(decoder.decode(decrypted))).toEqual({
      changed: { account: { Email: "1.2" } },
    });
  });

  test("does not follow redirects and reports the 3xx status for the hub to treat as a failure", async () => {
    const fetchStub = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          headers: { location: "https://elsewhere.example.test/" },
          status: 302,
        })
      )
    );
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      postPush(
        { keys: null, url: "https://push.example.test/redirect" },
        { "@type": "PushVerification", verificationCode: "code" },
        await importVapidKeys(await createVapidKeys()),
        "mailto:ops@example.test"
      )
    ).resolves.toEqual({ status: 302 });
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  test("posts unencrypted verification JSON and returns a failing status", async () => {
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        expect(request.headers.get("content-encoding")).toBeNull();
        expect(request.headers.get("content-type")).toBe("application/json");
        expect(request.redirect).toBe("manual");
        return request.json().then((body) => {
          expect(body).toEqual({
            "@type": "PushVerification",
            verificationCode: "code",
          });
          return new Response(new ReadableStream({ cancel }), { status: 503 });
        });
      })
    );

    await expect(
      postPush(
        { keys: null, url: "https://push.example.test/verify" },
        { "@type": "PushVerification", verificationCode: "code" },
        await importVapidKeys(await createVapidKeys()),
        "mailto:ops@example.test"
      )
    ).resolves.toEqual({ status: 503 });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
