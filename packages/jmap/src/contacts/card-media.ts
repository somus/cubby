// Photos by blobId (RFC 9610 §3, ADR 0025 D4): the store keeps a card's photos inline as `data:`
// URIs and names each by a `k` blobId; a write may name a photo by any blobId instead of its `uri`,
// read here before the store's synchronous write and checked to be an image.
import { Result } from "@cubby/result";
import { imageDataUri, MAX_PHOTO_BYTES, sniffImage } from "@cubby/store";
import type { AccountStore, Card } from "@cubby/store";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import { isObject } from "../core/patch";
import type { Args, BlobAccess, MethodContext } from "../core/types";
import { blobSize } from "../mail/blob";
import { resolveId } from "../mail/common";

/** The most photo octets one ContactCard/set or /copy reads by blobId. */
const PHOTOS_PER_CALL = 4 * 1024 * 1024;

/** A JSON object: not null, not an array. */

/**
 * The `BlobAccess` of an Account whose `k` blobIds the store answers from its cards; every other
 * blobId goes to `blobs`. Only the readers `blobs` has are given, so a caller that checks for one
 * still finds what it found.
 */
export const withCardMedia = (
  blobs: BlobAccess,
  store: AccountStore
): BlobAccess => {
  const { measure, open, size, sizeBound } = blobs;
  /** The card's photo for a `k` blobId (null when it names none), else undefined. */
  const media = (blobId: string) =>
    blobId.startsWith("k") ? store.cardMedia(blobId) : undefined;
  /** `other` for a blobId that is not a `k` one, else the photo's size. */
  const sized =
    <T>(other: (blobId: string) => Promise<T>) =>
    (blobId: string): Promise<T | number | null> => {
      const found = media(blobId);
      return found === undefined
        ? other(blobId)
        : Promise.resolve(found?.length ?? null);
    };
  return {
    ...blobs,
    ...(measure ? { measure: sized(measure) } : {}),
    ...(size ? { size: sized(size) } : {}),
    ...(sizeBound ? { sizeBound: sized(sizeBound) } : {}),
    ...(open
      ? {
          open: (blobId, range) => {
            const found = media(blobId);
            if (found === undefined) {
              return open(blobId, range);
            }
            const bytes = range
              ? found?.subarray(range.offset, range.offset + range.length)
              : found;
            return Promise.resolve(bytes ? new Blob([bytes]).stream() : null);
          },
        }
      : {}),
    read: (blobId) => {
      const found = media(blobId);
      return found === undefined ? blobs.read(blobId) : Promise.resolve(found);
    },
  };
};

/** A photo read by blobId: its sniffed image type and octets, or why it cannot be one. */
export type Photo = Result<{ type: string; bytes: Uint8Array }, JmapError>;

/**
 * The blobIds of the Media in a `media` value that name no `uri`: a Media with a `uri` keeps it,
 * and a `blobId` beside it, such as the one get gave it, is dropped unread.
 */
const mediaBlobIds = (media: unknown): string[] =>
  Object.values(isObject(media) ? media : {}).flatMap((entry) =>
    isObject(entry) &&
    typeof entry.blobId === "string" &&
    typeof entry.uri !== "string"
      ? [entry.blobId]
      : []
  );

const MEDIA_ENTRY = /^media\/[^/]+$/u;
const MEDIA_BLOB = /^media\/[^/]+\/blobId$/u;

/** The blobIds a card create or an update's PatchObject names in `media` to read. */
export const photoBlobIds = (value: Record<string, unknown>): string[] =>
  Object.entries(value).flatMap(([path, entry]) => {
    if (path === "media") {
      return mediaBlobIds(entry);
    }
    if (MEDIA_ENTRY.test(path)) {
      return mediaBlobIds({ entry });
    }
    return MEDIA_BLOB.test(path) && typeof entry === "string" ? [entry] : [];
  });

const invalidMedia = (description: string): JmapError =>
  jmapError("invalidProperties", description, { properties: ["media"] });

const notFound = (raw: string): Photo =>
  Result.err(jmapError("blobNotFound", `blob ${raw} not found`));

const TOO_LARGE: Photo = Result.err(
  jmapError(
    "tooLarge",
    `a photo is at most ${MAX_PHOTO_BYTES} octets, and one call reads at most ${PHOTOS_PER_CALL}`
  )
);

/** One photo's octets, sniffed for an image type, once its size is known to fit. */
const readPhoto = async (
  blobs: BlobAccess,
  raw: string,
  id: string
): Promise<Photo> => {
  const bytes = await blobs.read(id);
  if (!bytes) {
    return notFound(raw);
  }
  const type = bytes.length <= MAX_PHOTO_BYTES ? sniffImage(bytes) : null;
  return type
    ? Result.ok({ bytes, type })
    : Result.err(invalidMedia(`blob ${raw} is not a recognised image`));
};

/**
 * Reads the photos `blobIds` name, each at most `MAX_PHOTO_BYTES` and all at most
 * `PHOTOS_PER_CALL`, sized before any is read; each read is sniffed for an image type.
 */
export const readPhotos = async (
  ctx: MethodContext,
  blobIds: readonly string[],
  allowed: (blobId: string) => boolean = () => true
): Promise<Map<string, Photo>> => {
  const photos = new Map<string, Photo>();
  const { blobs } = ctx;
  let spent = 0;
  for (const raw of new Set(blobIds)) {
    const resolved = resolveId(ctx, raw);
    // A blob the caller may not name is one that does not exist for them.
    const id = resolved !== null && allowed(resolved) ? resolved : null;
    // oxlint-disable-next-line no-await-in-loop -- one photo at a time, within the call's bound
    const size = id && blobs ? await blobSize(blobs, id) : null;
    if (id === null || size === null || !blobs) {
      photos.set(raw, notFound(raw));
    } else if (size > MAX_PHOTO_BYTES || spent + size > PHOTOS_PER_CALL) {
      photos.set(raw, TOO_LARGE);
    } else {
      spent += size;
      // oxlint-disable-next-line no-await-in-loop -- as above
      photos.set(raw, await readPhoto(blobs, raw, id));
    }
  }
  return photos;
};

/**
 * The card with each Media that names a blobId and no `uri` given that photo as a `data:` URI and
 * its type; every `blobId` is dropped, since the store keeps photos inline. `changed` when a photo
 * was put in, which the set response reports (RFC 8620 §5.3).
 */
export const inlinePhotos = (
  card: Card,
  photos: ReadonlyMap<string, Photo>
): Result<{ card: Card; changed: boolean }, JmapError> => {
  if (!isObject(card.media)) {
    return Result.ok({ card, changed: false });
  }
  let changed = false;
  const entries: [string, unknown][] = [];
  for (const [key, entry] of Object.entries(card.media)) {
    if (!(isObject(entry) && entry.blobId !== undefined)) {
      entries.push([key, entry]);
      continue;
    }
    const { blobId, ...rest } = entry;
    if (typeof rest.uri === "string") {
      entries.push([key, rest]);
      continue;
    }
    const photo =
      typeof blobId === "string"
        ? photos.get(blobId)
        : Result.err(invalidMedia("a Media blobId must be a String"));
    if (!photo || photo.isErr()) {
      return Result.err(photo?.error ?? jmapError("blobNotFound"));
    }
    const { bytes, type } = photo.value;
    entries.push([
      key,
      { ...rest, mediaType: type, uri: imageDataUri(type, bytes) },
    ]);
    changed = true;
  }
  // fromEntries defines each key as its own, so no Media key reaches a prototype.
  return Result.ok({
    card: { ...card, media: Object.fromEntries(entries) },
    changed,
  });
};

/** The `media` a set reports when the server put photos in (RFC 8620 §5.3). */
export const reportedMedia = (inlined: {
  card: Card;
  changed: boolean;
}): Args => (inlined.changed ? { media: inlined.card.media } : {});
