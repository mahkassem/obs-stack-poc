import { io, type Socket } from "socket.io-client";

// Same origin by default: nginx (compose) / ingress (k8s) proxies /socket.io
// through to the realtime-service.
const WS_URL: string = import.meta.env.VITE_WS_URL || "/";

export function connectSocket(token: string): Socket {
  return io(WS_URL, { auth: { token } });
}
