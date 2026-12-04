// Cubby Worker entry: five handlers and three Durable Object classes.
import type { Env } from "./env";
import { app } from "./http/app";
import { email } from "./inbound/handler";
import { mailConnect } from "./mail-session/transport";
import { queue } from "./outbound/queue";
import { scheduled } from "./scheduled";

export { Account } from "./account/account-do";
export { Directory } from "./directory/directory-do";
export { PushHub } from "./push/push-hub-do";

export default {
  /** IMAP or SMTP submission over a connection another Worker forwards (`src/mail-session/`). */
  connect(socket: Socket, env: Env): Promise<void> {
    return mailConnect(socket, env);
  },
  email,
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
  queue,
  scheduled,
} satisfies ExportedHandler<Env>;
