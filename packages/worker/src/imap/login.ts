// IMAP AUTHENTICATE PLAIN's response; the login itself and its rate limits are
// `mail-session/login.ts`, shared with SMTP AUTH.

/**
 * AUTHENTICATE PLAIN's response (RFC 4616): the authzid, username and password, or null when it is
 * not base64 of `authzid NUL authcid NUL passwd`. An authzid equal to the authcid is read as none
 * (""); any other names the Shared Account the login acts as (ADR 0071).
 */
export const plainCredentials = (
  response: string
): { authzid: string; username: string; password: string } | null => {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(Uint8Array.from(atob(response), (c) => c.codePointAt(0) ?? 0));
  } catch {
    return null;
  }
  const parts = decoded.split("\0");
  if (parts.length !== 3) {
    return null;
  }
  const [authzid, username, password] = parts as [string, string, string];
  return {
    authzid: authzid === username ? "" : authzid,
    password,
    username,
  };
};
