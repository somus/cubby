import { describe, expect, test } from "vitest";

import { createScreen } from "../src/screen";

const ESC = "\u001B";

describe("terminal screen", () => {
  test("places text at cursor positions and ignores colours and modes", () => {
    const screen = createScreen(20, 3);
    screen.feed(`${ESC}[?1049h${ESC}[H${ESC}[1;31mInbox${ESC}[m`);
    screen.feed(`${ESC}[2;5HAll Mail${ESC}[3;1H${ESC}]0;title\u0007status`);
    expect(screen.text()).toBe("Inbox\n    All Mail\nstatus");
  });

  test("erases lines and the screen", () => {
    const screen = createScreen(10, 2);
    screen.feed("abcdefghij");
    screen.feed(`${ESC}[1;4H${ESC}[K`);
    expect(screen.text()).toBe("abc");
    screen.feed(`${ESC}[2;1Hrow two${ESC}[2J`);
    expect(screen.text()).toBe("");
  });

  test("gives wide characters two columns and keeps combining marks", () => {
    const screen = createScreen(20, 1);
    screen.feed(`日本語${ESC}[1;7H|e\u0301`);
    expect(screen.text()).toBe("日本語|e\u0301");
  });

  test("wraps at the right margin and scrolls at the bottom", () => {
    const screen = createScreen(4, 2);
    screen.feed("abcdefgh\r\nij");
    expect(screen.text()).toBe("efgh\nij");
  });
});
