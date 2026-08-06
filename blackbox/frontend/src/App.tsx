import { useCallback, useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { api, type Order, type Product, type User } from "./api";
import { connectSocket } from "./socket";

interface LiveEvent {
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export default function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("token"));
  const [user, setUser] = useState<User | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [paying, setPaying] = useState<Set<number>>(new Set());
  const socketRef = useRef<Socket | null>(null);

  const loadOrders = useCallback(async (tok: string) => {
    const res = await api<{ orders: Order[] }>("/orders", { token: tok });
    setOrders(res.orders);
  }, []);

  // On login: fetch user + data, connect the live event socket.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    (async () => {
      try {
        const me = await api<{ user: User }>("/auth/me", { token });
        if (cancelled) return;
        setUser(me.user);
        const prods = await api<{ products: Product[] }>("/products", { token });
        if (!cancelled) setProducts(prods.products);
        await loadOrders(token);
      } catch {
        if (!cancelled) {
          localStorage.removeItem("token");
          setToken(null);
          setUser(null);
        }
        return;
      }
      const socket = connectSocket(token);
      socketRef.current = socket;
      socket.on("event", (evt: LiveEvent) => {
        setEvents((prev) => [evt, ...prev].slice(0, 50));
        loadOrders(token).catch(() => {});
      });
    })();
    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
      socketRef.current = null;
    };
  }, [token, loadOrders]);

  async function submitAuth(path: "register" | "login") {
    setError(null);
    try {
      const res = await api<{ token: string; user: User }>(`/auth/${path}`, {
        method: "POST",
        body: { email, password },
      });
      localStorage.setItem("token", res.token);
      setToken(res.token);
      setUser(res.user);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function order(productId: number) {
    setError(null);
    try {
      await api("/orders", { method: "POST", body: { productId, qty: 1 }, token });
      if (token) await loadOrders(token);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  // Guard against a double-clicked Pay button. Without it each click is its own
  // payment attempt, and the backend used to turn that into a second capture at
  // the gateway. The backend now rejects the duplicate too — this just avoids
  // making the request at all, and stops the button lying about being clickable.
  async function pay(orderId: number) {
    if (paying.has(orderId)) return;
    setPaying((prev) => new Set(prev).add(orderId));
    setError(null);
    try {
      await api("/payments", { method: "POST", body: { orderId }, token });
      if (token) await loadOrders(token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPaying((prev) => {
        const next = new Set(prev);
        next.delete(orderId);
        return next;
      });
    }
  }

  function logout() {
    localStorage.removeItem("token");
    setToken(null);
    setUser(null);
    setOrders([]);
    setEvents([]);
  }

  if (!token || !user) {
    return (
      <main>
        <h1>Blackbox Shop</h1>
        <section>
          <h2>Sign in</h2>
          <input
            placeholder="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <input
            placeholder="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button onClick={() => submitAuth("login")}>Login</button>{" "}
          <button onClick={() => submitAuth("register")}>Register</button>
          {error && <p className="error">{error}</p>}
        </section>
      </main>
    );
  }

  return (
    <main>
      <h1>
        Blackbox Shop — {user.email} <button onClick={logout}>Logout</button>
      </h1>
      {error && <p className="error">{error}</p>}
      <section>
        <h2>Products</h2>
        <table>
          <tbody>
            {products.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>${(p.price_cents / 100).toFixed(2)}</td>
                <td>
                  <button onClick={() => order(p.id)}>Order</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <h2>Orders</h2>
        {orders.length === 0 ? (
          <p>No orders yet.</p>
        ) : (
          <table>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td>#{o.id}</td>
                  <td>${(o.amount_cents / 100).toFixed(2)}</td>
                  <td>
                    <span className={`badge ${o.status}`}>{o.status}</span>
                  </td>
                  <td>
                    {o.status === "pending" && (
                      <button onClick={() => pay(o.id)} disabled={paying.has(o.id)}>
                        {paying.has(o.id) ? "Paying…" : "Pay"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section>
        <h2>Live events</h2>
        {events.length === 0 ? (
          <p>Waiting for events… order and pay to see them arrive live.</p>
        ) : (
          <ul className="events">
            {events.map((e, i) => (
              <li key={i}>
                [{new Date(e.at).toLocaleTimeString()}] {e.type}{" "}
                {JSON.stringify(e.data)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
