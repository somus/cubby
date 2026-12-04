/** A source position. */
export interface Located {
  line: number;
  column: number;
}

/** A message tied to a script position, for warnings and runtime errors. */
export interface Diagnostic extends Located {
  message: string;
}

/** Thrown inside a run when a runtime error or a resource bound ends it; `execute` catches it. */
export class Abort {
  readonly diagnostic: Diagnostic;
  constructor(at: Located, message: string) {
    this.diagnostic = { column: at.column, line: at.line, message };
  }
}
