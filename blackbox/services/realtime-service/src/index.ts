import "../../_shared/profiling"; // must run before anything CPU-heavy
import { createServer } from "node:http";
import Redis from "ioredis";
import { Server } from "socket.io";
import { verifyToken, type AuthUser } from "../../_shared/auth";
import { continueEvent } from "../../_shared/otel";

const PORT = Number(process.env.PORT || 4005);
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

const httpServer = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "realtime" }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const io = new Server(httpServer, {
  cors: { origin: "*" }, // ponytail: same-origin behind nginx/ingress in practice
});

// Client sends its JWT in the socket.io handshake auth payload.
io.use((socket, next) => {
  try {
    const token = String(socket.handshake.auth?.token || "");
    (socket.data as { user: AuthUser }).user = verifyToken(token);
    next();
  } catch {
    next(new Error("unauthorized"));
  }
});

io.on("connection", (socket) => {
  const user = (socket.data as { user: AuthUser }).user;
  socket.join(`user:${user.id}`);
  console.log(`user ${user.id} connected`);
});

// Fan events published by order/payment services out to the owning user's room.
const sub = new Redis(REDIS_URL);
sub.subscribe("events").then(() => console.log("subscribed to events channel"));
sub.on("message", (_channel, raw) => {
  try {
    const event = JSON.parse(raw) as { userId?: number; otel?: Record<string, string> };
    if (event.userId) {
      // Continue the publisher's trace across the redis pub/sub hop.
      continueEvent("event.fanout", event.otel ?? {}, () => {
        io.to(`user:${event.userId}`).emit("event", event);
      });
    }
  } catch (err) {
    console.error("bad event payload", err);
  }
});

httpServer.listen(PORT, () => console.log(`realtime-service listening on :${PORT}`));
