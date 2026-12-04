// The pull import's IMAP session within one slice: reconnected after the server broke a bound, with
// its selected folder, and never reopened once the slice is cut short.
/* oxlint-disable max-classes-per-file -- the session and the one error it throws */
import type { ImportView } from "@cubby/store";

import type { FolderState, ImportSource } from "./source";

/** The slice was cut short: no command, login or reconnect starts any more. */
export class ImportCutShortError extends Error {
  override readonly name = "ImportCutShortError";
}

export class Session {
  readonly #connect: (
    view: ImportView,
    signal: AbortSignal
  ) => Promise<ImportSource>;
  readonly #view: ImportView;
  readonly #cutShort: () => boolean;
  #source: ImportSource | null = null;
  #connecting: AbortController | null = null;
  #folder: { path: string; uidValidity: number } | null = null;

  constructor(
    connect: (view: ImportView, signal: AbortSignal) => Promise<ImportSource>,
    view: ImportView,
    cutShort: () => boolean
  ) {
    this.#connect = connect;
    this.#view = view;
    this.#cutShort = cutShort;
  }

  get source(): ImportSource {
    if (!this.#source || this.#cutShort()) {
      throw new ImportCutShortError("the IMAP session is closed");
    }
    return this.#source;
  }

  async connect(): Promise<void> {
    if (this.#cutShort()) {
      throw new ImportCutShortError("the slice was cut short");
    }
    const controller = new AbortController();
    this.#connecting = controller;
    try {
      this.#source = await this.#connect(this.#view, controller.signal);
    } finally {
      if (this.#connecting === controller) {
        this.#connecting = null;
      }
    }
    if (this.#cutShort()) {
      this.abort();
      throw new ImportCutShortError("the slice was cut short");
    }
  }

  async open(path: string): Promise<FolderState | null> {
    const opened = await this.source.open(path);
    this.#folder = opened ? { path, uidValidity: opened.uidValidity } : null;
    return opened;
  }

  /** A fresh login with the same folder selected; a renumbered folder fails the slice. */
  async reconnect(): Promise<void> {
    this.abort();
    await this.connect();
    const folder = this.#folder;
    if (folder) {
      const opened = await this.source.open(folder.path);
      if (opened?.uidValidity !== folder.uidValidity) {
        throw new Error(`the folder ${folder.path} changed while it was read`);
      }
    }
  }

  abort(): void {
    this.#connecting?.abort();
    this.#source?.abort();
  }

  /** LOGOUT, bounded by the source; a session cut short is dropped instead. */
  async close(): Promise<void> {
    if (this.#cutShort()) {
      this.abort();
      return;
    }
    await this.#source?.close().catch(() => null);
  }
}
