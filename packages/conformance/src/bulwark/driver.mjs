// The browser side of the Bulwark run, a Node program (Playwright is proven under Node, not Bun).
// The harness starts it with one JSON argument and talks to it over stdin and stdout, one JSON
// object per line: it sends `{ id, op, args }`, the driver answers `{ id, value }` or
// `{ id, error }`. The operations are plain Playwright steps on one page (click, fill, wait, read
// attributes); what a check means lives in the harness (src/bulwark/bulwark.ts), not here.
//
// The driver writes a wire log, one JSON line per event, of everything the page exchanges with the
// JMAP origin (method, URL, Sec-Fetch-Mode, status; the request and response bodies of API calls),
// failed requests, console errors, page errors and the toasts Bulwark shows, so a check can say
// what the client sent and what Cubby answered (src/bulwark/wire.ts reads it back).
//
// Chromium accepts the harness certificate by its public key (`--ignore-certificate-errors-spki-list`)
// and checks every other certificate as usual: Chromium on macOS has no per-process CA option, and
// accepting the one leaf the harness made is narrower than ignoring certificate errors.
import { appendFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";

const options = JSON.parse(process.argv[2] ?? "{}");
const require = createRequire(path.join(options.modulesDir, "package.json"));
const { chromium } = require("playwright-core");

const wire = (event) => {
  appendFileSync(
    options.wirePath,
    `${JSON.stringify({ at: Date.now(), ...event })}\n`
  );
};
writeFileSync(options.wirePath, "");

const toJmap = (url) => url.startsWith(options.jmapOrigin);
const isApi = (url) => toJmap(url) && new URL(url).pathname === "/jmap/api";

const browser = await chromium.launch({
  args: [`--ignore-certificate-errors-spki-list=${options.spki}`],
  headless: true,
});
const context = await browser.newContext({
  acceptDownloads: true,
  locale: "en-US",
  timezoneId: "UTC",
  viewport: { height: 900, width: 1440 },
});
const page = await context.newPage();
page.setDefaultTimeout(options.timeoutMs ?? 20_000);

page.on("request", async (request) => {
  const url = request.url();
  if (!toJmap(url)) {
    return;
  }
  const headers = await request.allHeaders().catch(() => ({}));
  wire({
    authorization: (headers.authorization ?? "").split(" ")[0],
    body: isApi(url) ? request.postData() : undefined,
    fetchMode: headers["sec-fetch-mode"],
    kind: "request",
    method: request.method(),
    url,
  });
});
page.on("response", async (response) => {
  const request = response.request();
  const url = request.url();
  if (!toJmap(url)) {
    return;
  }
  const body = isApi(url) ? await response.text().catch(() => null) : null;
  wire({
    body,
    kind: "response",
    method: request.method(),
    request: isApi(url) ? request.postData() : undefined,
    status: response.status(),
    url,
  });
});
page.on("requestfailed", (request) => {
  wire({
    error: request.failure()?.errorText,
    kind: "failed",
    method: request.method(),
    url: request.url(),
  });
});
page.on("console", (message) => {
  if (message.type() === "error") {
    wire({ kind: "console", text: message.text() });
  }
});
page.on("pageerror", (error) => {
  wire({ kind: "pageerror", text: error.message });
});
/** What the next `window.prompt` is answered (the `promptAnswer` operation); the default otherwise. */
let promptAnswer;
page.on("dialog", async (dialog) => {
  wire({ kind: "dialog", text: dialog.message() });
  await dialog.accept(dialog.type() === "prompt" ? promptAnswer : undefined);
  promptAnswer = undefined;
});
// Bulwark's toasts (components/ui/toast.tsx) come and go; record each one as it appears, with its
// kind read from its icon's colour (only errors and warnings carry one).
await page.exposeFunction("cubbyToast", (kind, text) => {
  wire({ kind: "toast", text, type: kind });
});
await page.addInitScript(() => {
  const seen = new WeakSet();
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page, with this script
  const kindOf = (node) => {
    const icon = node.querySelector("svg")?.getAttribute("class") ?? "";
    if (icon.includes("text-red-600")) {
      return "error";
    }
    return icon.includes("text-amber-600") ? "warning" : "info";
  };
  const report = (node) => {
    if (!seen.has(node)) {
      seen.add(node);
      globalThis.cubbyToast?.(kindOf(node), node.textContent ?? "");
    }
  };
  new MutationObserver(() => {
    for (const node of document.querySelectorAll(".toast-item")) {
      report(node);
    }
  }).observe(document, { childList: true, subtree: true });
});

/** An element's text as rendered (innerText), not its raw text nodes; runs in the page. */
// oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- the text as shown
const shownText = (element) => element.innerText;

const ops = {
  attributes: ({ selector, names }) =>
    page.locator(selector).evaluateAll(
      (elements, keys) =>
        elements.map((element) =>
          Object.fromEntries(
            keys.map((key) => [
              key,
              key === "text"
                ? // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- the text as shown
                  element.innerText
                : element.getAttribute(key),
            ])
          )
        ),
      names
    ),
  click: ({ selector, button, force, timeout }) =>
    page.locator(selector).first().click({ button, force, timeout }),
  count: ({ selector }) => page.locator(selector).count(),
  download: async ({ selector, savePath }) => {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator(selector).first().click(),
    ]);
    await download.saveAs(savePath);
    return download.suggestedFilename();
  },
  evaluate: ({ expression }) => page.evaluate(expression),
  fill: ({ selector, value }) => page.locator(selector).first().fill(value),
  frameText: ({ frame, selector }) =>
    page.frameLocator(frame).first().locator(selector).evaluate(shownText),
  goto: async ({ url }) => {
    await page.goto(url);
  },
  hover: ({ selector }) => page.locator(selector).first().hover(),
  promptAnswer: ({ value }) => {
    promptAnswer = value;
  },
  press: ({ selector, key }) =>
    selector
      ? page.locator(selector).first().press(key)
      : page.keyboard.press(key),
  reload: async () => {
    await page.reload();
  },
  screenshot: async ({ path: file }) => {
    await page.screenshot({ path: file });
  },
  setInputFiles: ({ selector, files }) =>
    page.locator(selector).first().setInputFiles(files),
  text: ({ selector }) => page.locator(selector).first().evaluate(shownText),
  type: ({ selector, text }) =>
    page.locator(selector).first().pressSequentially(text),
  waitFor: ({ selector, state, timeout }) =>
    page.locator(selector).first().waitFor({ state, timeout }),
};

const reply = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const unknownOperation = (op) => () => {
  throw new Error(`unknown operation ${op}`);
};

/** Runs one operation and answers it; a failure goes to the wire log in full. */
const perform = async ({ id, op, args = {} }) => {
  try {
    const value = await (ops[op] ?? unknownOperation(op))(args);
    // An operation with no result answers without `value`.
    reply({ id, value });
  } catch (error) {
    const text = String(error instanceof Error ? error.message : error);
    wire({ args, kind: "op-error", op, text });
    reply({ error: text.split("\n")[0], id });
  }
};

const lines = createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.op === "close") {
    await browser.close();
    reply({ id: message.id, value: null });
    process.exit(0);
  }
  await perform(message);
});
lines.on("close", async () => {
  await browser.close();
  process.exit(0);
});
reply({ id: 0, value: "ready" });
