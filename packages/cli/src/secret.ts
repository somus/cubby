// Reading a secret the CLI must send but never take from its arguments, where `ps` and the shell
// history would show it: from standard input, or typed at a terminal with echo off.

/** Everything on standard input, without one trailing line break. */
export const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks)
    .toString("utf-8")
    .replace(/\r?\n$/u, "");
};

/**
 * Asks on standard error and reads one line from the terminal with echo off; null when standard
 * input is not a terminal or the User pressed Ctrl-C or Ctrl-D.
 */
export const promptSecret = (prompt: string): Promise<string | null> => {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    return Promise.resolve(null);
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf-8");
  // oxlint-disable-next-line promise/avoid-new -- settled by the terminal's key presses
  return new Promise((resolve) => {
    let typed = "";
    let finish: (value: string | null) => void = resolve;
    const onData = (data: string) => {
      for (const character of data) {
        if (character === "\r" || character === "\n") {
          finish(typed);
          return;
        }
        if (character === "\u0003" || character === "\u0004") {
          finish(null);
          return;
        }
        typed =
          character === "\u007F" || character === "\b"
            ? typed.slice(0, -1)
            : typed + character;
      }
    };
    finish = (value) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      resolve(value);
    };
    stdin.on("data", onData);
  });
};
