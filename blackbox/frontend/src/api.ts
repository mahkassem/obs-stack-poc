// All REST traffic goes through the api-gateway (proxied by nginx/ingress at /api).
const API_URL: string = import.meta.env.VITE_API_URL || "/api";

export interface User {
  id: number;
  email: string;
}
export interface Product {
  id: number;
  name: string;
  price_cents: number;
  stock: number;
}
export interface Order {
  id: number;
  product_id: number;
  qty: number;
  amount_cents: number;
  status: "pending" | "paid";
}

export async function api<T>(
  path: string,
  opts: { method?: string; body?: unknown; token?: string | null } = {}
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: opts.method || "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}
