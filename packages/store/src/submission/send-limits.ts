// The outbound size limit every submission path enforces: the JMAP methods refuse above it, the
// Worker's send job fails a message that still assembles above it.

/** Cloudflare's 5 MiB limit less 16 KiB for the headers it adds (Received, DKIM-Signature, ...). */
export const MAX_SEND_SIZE = 5 * 1024 * 1024 - 16 * 1024;
