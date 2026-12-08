// A minimal Marionette client for driving Thunderbird from the checklist drivers: runs one script
// in the chrome context of Thunderbird's main window (its privileged JavaScript, the same APIs the
// UI calls) and prints what the script returns as JSON, or saves a screenshot of a window.
// Thunderbird must run with --marionette and MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1.
//
//   bun marionette.ts exec <script file> [json argument ...]
//   bun marionette.ts screenshot <png file> [window type, default mail:3pane]
//
// The script is the body of an async function; `args` holds the arguments. A prompt open over the
// window is dismissed and fails the next command, unless MARIONETTE_PROMPTS names another
// unhandledPromptBehavior (WebDriver's), such as `accept`.
/* oxlint-disable no-await-in-loop -- Marionette answers one command at a time */
import { readFile, writeFile } from "node:fs/promises";

const PORT = Number(process.env.MARIONETTE_PORT ?? 2828);

/** Marionette's wire format: `<length>:<JSON>`, a reply being `[1, id, error, result]`. */
const connect = async () => {
  let buffer = Buffer.alloc(0);
  const packets: unknown[][] = [];
  let arrived = Promise.withResolvers<null>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: PORT,
    socket: {
      data: (_socket, chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const colon = buffer.indexOf(":");
          const length = Number(buffer.subarray(0, colon).toString());
          if (colon === -1 || buffer.length < colon + 1 + length) {
            return;
          }
          packets.push(
            JSON.parse(
              buffer.subarray(colon + 1, colon + 1 + length).toString()
            )
          );
          buffer = buffer.subarray(colon + 1 + length);
          arrived.resolve(null);
        }
      },
    },
  });
  const receive = async (): Promise<unknown[]> => {
    while (packets.length === 0) {
      await arrived.promise;
      arrived = Promise.withResolvers<null>();
    }
    return packets.shift() ?? [];
  };
  // The server speaks first, with its protocol level.
  await receive();
  let id = 0;
  const send = async (name: string, params: unknown): Promise<unknown> => {
    id += 1;
    const body = JSON.stringify([0, id, name, params]);
    socket.write(`${Buffer.byteLength(body)}:${body}`);
    const reply = await receive();
    if (reply[2]) {
      throw new Error(`${name}: ${JSON.stringify(reply[2])}`);
    }
    return reply[3];
  };
  return { close: () => socket.end(), send };
};

const [command, target = "", ...rest] = Bun.argv.slice(2);
const client = await connect();
// Marionette reads the capabilities from the parameters themselves, not from alwaysMatch.
await client.send(
  "WebDriver:NewSession",
  process.env.MARIONETTE_PROMPTS
    ? { unhandledPromptBehavior: process.env.MARIONETTE_PROMPTS }
    : {}
);
await client.send("Marionette:SetContext", { value: "chrome" });
await client.send("WebDriver:SetTimeouts", { script: 600_000 });
try {
  if (command === "exec") {
    const body = await readFile(target, "utf-8");
    const { value } = (await client.send("WebDriver:ExecuteScript", {
      args: rest.map((arg) => JSON.parse(arg)),
      script: `const args = arguments; return (async () => {\n${body}\n})();`,
    })) as { value: unknown };
    console.log(JSON.stringify(value));
  } else if (command === "screenshot") {
    const type = rest[0] ?? "mail:3pane";
    const handles = (await client.send(
      "WebDriver:GetWindowHandles",
      {}
    )) as string[];
    for (const handle of handles) {
      await client.send("WebDriver:SwitchToWindow", { handle });
      const { value } = (await client.send("WebDriver:ExecuteScript", {
        args: [],
        script: "return document.documentElement.getAttribute('windowtype');",
      })) as { value: string | null };
      if (value === type) {
        break;
      }
    }
    const { value } = (await client.send("WebDriver:TakeScreenshot", {
      full: false,
    })) as { value: string };
    await writeFile(target, Buffer.from(value, "base64"));
  } else {
    throw new Error(`unknown command ${command}`);
  }
} finally {
  await client.send("WebDriver:DeleteSession", {}).catch(() => null);
  client.close();
}
