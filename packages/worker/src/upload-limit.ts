/**
 * `maxSizeUpload` when the server setting is absent: Cloudflare's request body limit on the Free and
 * Pro plans. Business allows 200 MB; an Operator on Business raises `maxSizeUpload` to match.
 */
const DEFAULT_MAX_SIZE_UPLOAD = 100_000_000;

/**
 * The one reading of the `maxSizeUpload` server setting, shared by the Session document, the upload
 * endpoint and the Account settings snapshot (`maxSizeBlobSet`): a positive safe integer, else the
 * default. No other key is read.
 */
export const maxSizeUpload = (settings: Record<string, unknown>): number => {
  const value = settings.maxSizeUpload;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_SIZE_UPLOAD;
};
