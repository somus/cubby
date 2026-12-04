// A minimal terminal screen for the TUI clients the harness drives (aerc, meli): enough of ECMA-48
// to know which text is where, so a check can assert lightly on what the client shows. Colours,
// modes and queries are ignored; the clients draw with cursor positioning, erases and plain text.

/** A terminal screen fed with a client's output; `text()` is its current contents. */
export interface Screen {
  feed: (chunk: string) => void;
  /** The screen as lines, trailing blanks trimmed. A wide character's second cell is dropped. */
  text: () => string;
}

/** A cell that continues the wide character to its left. */
const CONTINUATION = "";

const WIDE: [number, number][] = [
  [0x11_00, 0x11_5f],
  [0x2e_80, 0xa4_cf],
  [0xac_00, 0xd7_a3],
  [0xf9_00, 0xfa_ff],
  [0xfe_30, 0xfe_4f],
  [0xff_00, 0xff_60],
  [0xff_e0, 0xff_e6],
  [0x1_f3_00, 0x1_f6_4f],
  [0x1_f9_00, 0x1_f9_ff],
  [0x2_00_00, 0x3_ff_fd],
];

const ZERO_WIDTH: [number, number][] = [
  [0x03_00, 0x03_6f],
  [0x20_0b, 0x20_0f],
  [0xfe_00, 0xfe_0f],
];

const inRanges = (code: number, ranges: [number, number][]) =>
  ranges.some(([low, high]) => code >= low && code <= high);

/** Columns a code point takes: 0 for combining marks, 2 for East Asian wide and emoji, else 1. */
const charWidth = (char: string): number => {
  const code = char.codePointAt(0) ?? 0;
  if (inRanges(code, ZERO_WIDTH)) {
    return 0;
  }
  return inRanges(code, WIDE) ? 2 : 1;
};

const ESC = "\u001B";
const BEL = "\u0007";

type Mode = "text" | "escape" | "csi" | "string" | "string-escape" | "charset";

/** A CSI sequence's numeric parameter at `index`; absent or 0 means `fallback`. */
const parameter = (params: number[], index: number, fallback: number) => {
  const value = params[index];
  return value === undefined || Number.isNaN(value) || value === 0
    ? fallback
    : value;
};

export const createScreen = (cols: number, rows: number): Screen => {
  const blankRow = () => Array.from({ length: cols }, () => " ");
  const blankGrid = () => Array.from({ length: rows }, blankRow);
  let grid = blankGrid();
  let row = 0;
  let col = 0;
  let mode: Mode = "text";
  let csi = "";

  const current = () => grid[row] as string[];
  const scrollUp = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      grid.shift();
      grid.push(blankRow());
    }
  };
  const lineFeed = () => {
    if (row === rows - 1) {
      scrollUp(1);
    } else {
      row += 1;
    }
  };
  const erase = (line: string[], from: number, to: number) => {
    for (
      let index = Math.max(0, from);
      index < Math.min(cols, to);
      index += 1
    ) {
      line[index] = " ";
    }
  };
  const eraseRows = (from: number, to: number) => {
    for (const line of grid.slice(from, to)) {
      erase(line, 0, cols);
    }
  };

  const put = (char: string) => {
    const width = charWidth(char);
    if (width === 0) {
      if (col > 0) {
        const line = current();
        line[col - 1] += char;
      }
      return;
    }
    if (col + width > cols) {
      col = 0;
      lineFeed();
    }
    const line = current();
    line[col] = char;
    if (width === 2 && col + 1 < cols) {
      line[col + 1] = CONTINUATION;
    }
    col += width;
  };

  type Handler = (params: number[]) => void;
  const position: Handler = (params) => {
    row = parameter(params, 0, 1) - 1;
    col = parameter(params, 1, 1) - 1;
  };
  const down: Handler = (params) => {
    row += parameter(params, 0, 1);
  };
  const right: Handler = (params) => {
    col += parameter(params, 0, 1);
  };
  const column: Handler = (params) => {
    col = parameter(params, 0, 1) - 1;
  };
  /** CSI final bytes that move the cursor or change text; anything else (SGR, modes) is ignored. */
  const CSI: Record<string, Handler> = {
    "@": (params) => {
      const line = current();
      const blanks = Array.from({ length: parameter(params, 0, 1) }, () => " ");
      line.splice(col, 0, ...blanks);
      line.length = cols;
    },
    A: (params) => {
      row -= parameter(params, 0, 1);
    },
    B: down,
    C: right,
    D: (params) => {
      col -= parameter(params, 0, 1);
    },
    E: (params) => {
      row += parameter(params, 0, 1);
      col = 0;
    },
    F: (params) => {
      row -= parameter(params, 0, 1);
      col = 0;
    },
    G: column,
    H: position,
    J: (params) => {
      const how = params[0] || 0;
      if (how === 0) {
        erase(current(), col, cols);
        eraseRows(row + 1, rows);
      } else if (how === 1) {
        erase(current(), 0, col + 1);
        eraseRows(0, row);
      } else {
        grid = blankGrid();
      }
    },
    K: (params) => {
      const how = params[0] || 0;
      erase(current(), how === 0 ? col : 0, how === 1 ? col + 1 : cols);
    },
    P: (params) => {
      const line = current();
      line.splice(col, parameter(params, 0, 1));
      while (line.length < cols) {
        line.push(" ");
      }
    },
    S: (params) => {
      scrollUp(parameter(params, 0, 1));
    },
    X: (params) => {
      erase(current(), col, col + parameter(params, 0, 1));
    },
    "`": column,
    a: right,
    d: (params) => {
      row = parameter(params, 0, 1) - 1;
    },
    e: down,
    f: position,
  };

  const runCsi = (sequence: string) => {
    const final = sequence.at(-1) ?? "";
    const body = sequence.slice(0, -1);
    if (/^[?<=>]/u.test(body)) {
      // Private modes and queries: the alternate screen starts blank.
      if (/^\?(?:1049|47|1047)$/u.test(body) && final === "h") {
        grid = blankGrid();
      }
      return;
    }
    const handler = CSI[final];
    if (handler) {
      handler(body.split(";").map((value) => Math.trunc(Number(value))));
      row = Math.max(0, Math.min(rows - 1, row));
      col = Math.max(0, Math.min(cols - 1, col));
    }
  };

  /** After ESC: the kind of sequence that follows, or a one-character one (RIS resets). */
  const stepEscape = (char: string) => {
    if (char === "[") {
      csi = "";
      mode = "csi";
    } else if ("]P_^".includes(char)) {
      mode = "string";
    } else if ("()*+".includes(char)) {
      mode = "charset";
    } else {
      if (char === "c") {
        grid = blankGrid();
        row = 0;
        col = 0;
      }
      mode = "text";
    }
  };

  /** How each escape-sequence mode consumes one character. */
  const SEQUENCE: Record<Exclude<Mode, "text">, (char: string) => void> = {
    charset: () => {
      mode = "text";
    },
    csi: (char) => {
      csi += char;
      if (char >= "@" && char <= "~") {
        runCsi(csi);
        mode = "text";
      }
    },
    escape: stepEscape,
    // OSC, DCS, PM and APC strings end at BEL or ST (ESC \).
    string: (char) => {
      if (char === BEL) {
        mode = "text";
      } else if (char === ESC) {
        mode = "string-escape";
      }
    },
    "string-escape": (char) => {
      mode = char === "\\" ? "text" : "string";
    },
  };

  /** Consumes one character of an escape sequence; returns false in text mode. */
  const stepSequence = (char: string): boolean => {
    if (mode === "text") {
      return false;
    }
    SEQUENCE[mode](char);
    return true;
  };

  const CONTROL: Record<string, () => void> = {
    "\b": () => {
      col = Math.max(0, col - 1);
    },
    "\t": () => {
      col = Math.min(cols - 1, (Math.floor(col / 8) + 1) * 8);
    },
    "\n": lineFeed,
    "\u000B": lineFeed,
    "\u000C": lineFeed,
    "\r": () => {
      col = 0;
    },
    [ESC]: () => {
      mode = "escape";
    },
  };

  const step = (char: string) => {
    if (stepSequence(char)) {
      return;
    }
    const control = CONTROL[char];
    if (control) {
      control();
    } else if (char >= " " && char !== "\u007F") {
      put(char);
    }
  };

  return {
    feed: (chunk) => {
      for (const char of chunk) {
        step(char);
      }
    },
    text: () =>
      grid
        .map((line) => line.join("").trimEnd())
        .join("\n")
        .trimEnd(),
  };
};
