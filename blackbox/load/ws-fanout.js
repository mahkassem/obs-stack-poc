// Websocket fan-out test: the realtime tier is the one component whose load
// is CONNECTION-shaped, not request-shaped — and it has never been load
// tested (the purchase-flow test talks HTTP only and never opens a socket).
//
// Each VU:
//   1. opens a socket.io connection (raw Engine.IO v4 over k6/ws — the
//      handshake is: recv "0{...}" open, send "40{auth}" connect,
//      recv "40{...}" ack; server pings "2", we pong "3")
//   2. buys a product over HTTP on the same account
//   3. measures POST /payments 202 -> "order.updated: paid" arriving on the
//      socket: `ws_event_latency_ms`
//
// The measurement this exists for: the last hop (Redis pub/sub -> socket)
// is at-most-once by design — an event published while a socket is
// reconnecting is gone forever. `ws_events_lost` counts flows where the
// order DID settle (confirmed over HTTP) but the socket never heard about
// it. Any nonzero value under plain load — no restarts, no chaos — is a bug.
//
// Also watch: kubectl -n blackbox get hpa realtime-service -w
// The HPA targets CPU (70% of 100m), and socket fan-out barely moves CPU, so
// the expected observation is: connections climb, replicas don't. That's the
// "HPA scales on the wrong signal for this tier" finding, live.
//
//   k6 run blackbox/load/ws-fanout.js
//   WS_URL=ws://localhost:8080 BASE_URL=http://localhost:8080/api k6 run ...   # compose
import ws from "k6/ws";
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import { BASE, jsonHeaders, setupUsers, tokenForVu } from "./lib.js";

const WS_BASE = __ENV.WS_URL || "ws://localhost";
const SOCKETS = Number(__ENV.SOCKETS || 100);

const eventLatency = new Trend("ws_event_latency_ms", true);
const eventsReceived = new Counter("ws_events_received");
const eventsLost = new Counter("ws_events_lost");
const connectFailures = new Counter("ws_connect_failures");

export const options = {
  // Sequential registration + inline bcrypt on 100m-CPU pods is slow; the
  // k6 default 60s setupTimeout is not enough at SOCKETS=100.
  setupTimeout: "300s",
  scenarios: {
    fanout: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "2m", target: SOCKETS }, // connections build up
        { duration: "5m", target: SOCKETS }, // steady concurrent sockets
        { duration: "30s", target: 0 },
      ],
    },
  },
  thresholds: {
    ws_event_latency_ms: ["p(95)<2000"], // publish -> fanout should be fast
    ws_events_lost: ["count==0"], // any loss under plain load is a defect
    checks: ["rate>0.97"],
  },
};

export function setup() {
  return setupUsers(SOCKETS);
}

export default function (data) {
  const token = tokenForVu(data);
  const headers = jsonHeaders(token);
  const url = `${WS_BASE}/socket.io/?EIO=4&transport=websocket`;

  let orderId = null;
  let payAt = 0;
  let gotPaidEvent = false;

  const res = ws.connect(url, {}, (socket) => {
    let connected = false;

    socket.on("open", () => {
      /* wait for the engine.io open packet before connecting the namespace */
    });

    socket.on("message", (msg) => {
      if (msg.startsWith("0")) {
        // engine.io open -> connect the "/" namespace with the JWT, exactly
        // like the SPA does via `auth: { token }` (frontend/src/socket.ts)
        socket.send(`40${JSON.stringify({ token })}`);
      } else if (msg === "2") {
        socket.send("3"); // engine.io ping -> pong, or the server drops us
      } else if (msg.startsWith("44")) {
        connectFailures.add(1);
        socket.close();
      } else if (msg.startsWith("40")) {
        connected = true;
        // Namespace connected: run one purchase over HTTP on this account.
        const order = http.post(
          `${BASE}/orders`,
          JSON.stringify({ productId: data.productId, qty: 1 }),
          { headers, tags: { name: "POST /orders" } }
        );
        if (order.status !== 201) {
          socket.close();
          return;
        }
        orderId = order.json("id");
        const pay = http.post(`${BASE}/payments`, JSON.stringify({ orderId }), {
          headers,
          tags: { name: "POST /payments" },
        });
        check(pay, { "payment accepted (202)": (r) => r.status === 202 });
        payAt = Date.now();
      } else if (msg.startsWith("42")) {
        // 42["event",{ type, userId, data: { order: {...} }, ... }] —
        // order.updated wraps the row as data.order (see order-service's
        // publish and docs/api.md), NOT as data itself
        try {
          const [, event] = JSON.parse(msg.slice(2));
          const isOurPaidUpdate =
            event &&
            event.type === "order.updated" &&
            event.data &&
            event.data.order &&
            event.data.order.id === orderId &&
            event.data.order.status === "paid";
          if (isOurPaidUpdate) {
            gotPaidEvent = true;
            eventLatency.add(Date.now() - payAt);
            eventsReceived.add(1);
            // Keep the socket open a little — a herd of simultaneous
            // disconnects is its own (different) test.
            socket.setTimeout(() => socket.close(), 3000 + Math.random() * 5000);
          }
        } catch (_) {
          /* non-JSON frame — ignore */
        }
      }
    });

    // Hard deadline for the whole iteration's socket life.
    socket.setTimeout(() => {
      if (orderId && !gotPaidEvent) {
        // The socket never heard the news — but did the order actually
        // settle? Only then is it a LOST event rather than slow settlement.
        const r = http.get(`${BASE}/orders`, { headers, tags: { name: "GET /orders (verify)" } });
        const orders = (r.status === 200 && r.json("orders")) || [];
        const mine = orders.find((o) => o.id === orderId);
        if (mine && mine.status === "paid") eventsLost.add(1);
      }
      socket.close();
    }, 60000);

    socket.on("error", () => {
      if (!connected) connectFailures.add(1);
    });
  });

  check(res, { "ws handshake 101": (r) => r && r.status === 101 });
  sleep(1);
}
