// `connect()` of `cloudflare:sockets` over `node:net`, plain TCP only, so Node tests drive imapflow
// through the same sockets transport the Worker uses.
import { once } from "node:events";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

import type { SocketsConnect } from "imapflow";

const settled = async (socket: Socket, event: string): Promise<undefined> => {
  await once(socket, event);
};

export const nodeConnect: SocketsConnect = ({ hostname, port }, options) => {
  if (options?.secureTransport === "on") {
    throw new Error("the Node test socket has no TLS");
  }
  const socket = netConnect({ host: hostname, port });
  const { readable, writable } = Duplex.toWeb(socket);
  return {
    close: () => {
      socket.destroy();
      return Promise.resolve();
    },
    closed: settled(socket, "close"),
    opened: settled(socket, "connect"),
    readable,
    startTls: () => {
      throw new Error("the Node test socket has no STARTTLS");
    },
    writable,
  };
};
