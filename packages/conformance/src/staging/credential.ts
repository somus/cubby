// The one module of the conformance harness that imports another package: the staging Operator's
// credential is read through the CLI's own profile resolution (its file-permission checks and
// tokenCommand handling) rather than a copy of it. Nothing here prints the credential.
import { resolveProfile } from "@cubby/cli/src/client";

/** The URL and Operator token the named CLI profile holds; CUBBY_URL and CUBBY_TOKEN are ignored. */
export const stagingCredential = async (
  profile: string,
  warn: (message: string) => void
): Promise<{ url: string; token: string }> => {
  const resolved = await resolveProfile({
    ignoreEnvironment: true,
    profile,
    warn,
  });
  if (resolved.isErr()) {
    throw new Error(`CLI profile '${profile}': ${resolved.error.message}`);
  }
  return { token: resolved.value.token, url: resolved.value.url };
};
