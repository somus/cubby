// SASL over SMTP AUTH (RFC 4954): base64 responses, PLAIN's message (RFC 4616) and LOGIN's two
// plain responses (draft-murchison-sasl-login).

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A canonical base64 string's bytes; null for anything else. */
export const decodeBase64 = (text: string): Uint8Array | null => {
  if (!BASE64.test(text)) {
    return null;
  }
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.codePointAt(i) ?? 0;
  }
  return out;
};

/** A SASL response as text: UTF-8 without NUL; null otherwise. LOGIN's username and password. */
export const saslText = (bytes: Uint8Array): string | null => {
  if (bytes.includes(0)) {
    return null;
  }
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
};

export interface PlainCredentials {
  /** The identity to act as; "" when the client left it out. */
  authzid: string;
  username: string;
  password: string;
}

/** PLAIN's `[authzid] NUL authcid NUL passwd`; null when malformed or not UTF-8. */
export const decodePlain = (bytes: Uint8Array): PlainCredentials | null => {
  const first = bytes.indexOf(0);
  const second = first === -1 ? -1 : bytes.indexOf(0, first + 1);
  if (second === -1) {
    return null;
  }
  const authzid = saslText(bytes.subarray(0, first));
  const username = saslText(bytes.subarray(first + 1, second));
  const password = saslText(bytes.subarray(second + 1));
  if (authzid === null || !username || !password) {
    return null;
  }
  return { authzid, password, username };
};
