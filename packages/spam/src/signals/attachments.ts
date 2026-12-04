import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * Executable and script extensions: Gmail's blocked attachment list, plus macro-enabled
 * Office formats.
 */
const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ade",
  "adp",
  "apk",
  "appx",
  "appxbundle",
  "bat",
  "cab",
  "chm",
  "cmd",
  "com",
  "cpl",
  "diagcab",
  "diagcfg",
  "diagpkg",
  "dll",
  "dmg",
  "docm",
  "ex",
  "ex_",
  "exe",
  "hta",
  "img",
  "ins",
  "iso",
  "isp",
  "jar",
  "jnlp",
  "js",
  "jse",
  "lib",
  "lnk",
  "mde",
  "mjs",
  "msc",
  "msi",
  "msix",
  "msixbundle",
  "msp",
  "mst",
  "nsh",
  "pif",
  "pptm",
  "ps1",
  "scr",
  "sh",
  "sct",
  "shb",
  "sys",
  "vb",
  "vbe",
  "vbs",
  "vhd",
  "vxd",
  "wsc",
  "wsf",
  "wsh",
  "xll",
  "xlsm",
]);

/** Declared media types of executables and scripts (lowercase, no parameters). */
const EXECUTABLE_TYPES: ReadonlySet<string> = new Set([
  "application/hta",
  "application/java-archive",
  "application/javascript",
  "application/vnd.microsoft.portable-executable",
  "application/vnd.ms-cab-compressed",
  "application/x-bat",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-javascript",
  "application/x-ms-installer",
  "application/x-ms-shortcut",
  "application/x-msdos-program",
  "application/x-msdownload",
  "application/x-msi",
  "application/x-sh",
  "application/x-vbscript",
  "text/javascript",
  "text/vbscript",
]);

/** An attachment as the body structure describes it. */
export interface AttachmentInfo {
  name: string | null;
  /** Lowercase media type. */
  type: string;
}

/** The last extension of a file name, ignoring trailing dots and spaces. */
const extensionOf = (name: string): string | null => {
  const trimmed = name
    .trim()
    .replace(/[.\s]+$/u, "")
    .toLowerCase();
  const dot = trimmed.lastIndexOf(".");
  return dot === -1 || dot === trimmed.length - 1
    ? null
    : trimmed.slice(dot + 1);
};

const isExecutableName = (name: string | null): boolean => {
  if (name === null) {
    return false;
  }
  const extension = extensionOf(name);
  return extension !== null && EXECUTABLE_EXTENSIONS.has(extension);
};

/**
 * An executable or script attachment by extension or declared type, or an archive
 * whose listing (file names supplied by the caller) contains one: `executableAttachment` (+3).
 * Only names and types are inspected; no attachment content is read.
 */
export const attachmentsSignal = (
  attachments: readonly AttachmentInfo[],
  archiveEntries: readonly string[] = [],
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  for (const attachment of attachments) {
    if (isExecutableName(attachment.name)) {
      return {
        points: weights.executableAttachment,
        reason: `executable attachment ${attachment.name ?? ""}`,
      };
    }
    if (EXECUTABLE_TYPES.has(attachment.type)) {
      return {
        points: weights.executableAttachment,
        reason: `executable attachment type ${attachment.type}`,
      };
    }
  }
  const listed = archiveEntries.find(isExecutableName);
  if (listed !== undefined) {
    return {
      points: weights.executableAttachment,
      reason: `archive contains ${listed}`,
    };
  }
  return NO_SIGNAL;
};
