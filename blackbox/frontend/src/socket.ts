import { io, type Socket } from "socket.io-client";

// Same origin by default: nginx (compose) / ingress (k8s) proxies /socket.io
// through to the realtime-service.
const WS_URL: string = import.meta.env.VITE_WS_URL || "/";

export function connectSocket(token: string): Socket {
  // websocket-only: the polling handshake needs sticky sessions, which the
  // 2-replica realtime deployment (HPA min 2) doesn't have.
  return io(WS_URL, { auth: { token }, transports: ["websocket"] });
}
