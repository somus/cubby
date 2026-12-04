// Preloaded into the jmapio suite's Node process with `--import`. The suite opens its push callback
// channel with `fetch("https://smee.io/new")`; this sends that one request to the harness's local
// relay (CUBBY_PUSH_RELAY_URL) instead, which answers with a channel on itself. Every other request
// goes through untouched. The suite's own files are not modified.
const relay = process.env.CUBBY_PUSH_RELAY_URL;
const original = globalThis.fetch;

const target = (input) => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

// `none` (a deployed target, which cannot reach a local relay): the channel request fails, as when
// smee.io is unreachable, so the suite skips its push callback tests and never posts to smee.io.
if (relay === "none") {
  globalThis.fetch = (input, init) =>
    target(input) === "https://smee.io/new"
      ? Promise.reject(
          new TypeError("no push relay is reachable from this target")
        )
      : original(input, init);
} else if (relay) {
  globalThis.fetch = (input, init) =>
    target(input) === "https://smee.io/new"
      ? original(`${relay}/new`, init)
      : original(input, init);
}
