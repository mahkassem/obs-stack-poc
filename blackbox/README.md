# Blackbox e-commerce microservices POC

A from-scratch reference microservices stack that runs identically in Docker Compose
and Kubernetes, provisioned by Terraform and delivered by ArgoCD.

**Flow:** register/login → browse products → create an order → pay → watch the
order/payment status update live over websockets.

```
            ┌── React (Vite) frontend ──┐
            │  socket.io-client ─────────┼──────────────┐
            └──────────┬─────────────────┘              │
                       │ REST (/api/*)                  │ ws
                ┌──────▼───────┐                 ┌──────▼────────┐
                │ api-gateway  │                 │ realtime-svc  │
                │ (http-proxy) │                 │ socket.io     │
                └──┬──┬──┬──┬──┘                 └──────▲────────┘
     ┌─────────────┘  │  │  └───────────┐               │ subscribe
┌────▼─────┐ ┌────────▼─┐ ┌▼─────────┐ ┌▼─────────┐     │
│ auth-svc │ │ product- │ │order-svc │ │ payment- │──publish──► Redis
│          │ │ svc      │ │          │ │ svc      │     (pub/sub)
└────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘
  auth_db     product_db    order_db     payment_db   (Postgres per service)
```

Everything is TypeScript (Node 20 services, Vite + React frontend). `ponytail:`
comments mark deliberate POC shortcuts.

## Run it — Docker Compose (primary)

```sh
cd blackbox
cp .env.example .env
docker compose up --build
```

Open **http://localhost:8080** → register → order → pay → watch the live event feed.
nginx in the frontend container proxies `/api/*` to the gateway and `/socket.io` to
the realtime service, so the browser only ever talks to one origin.

Smoke checks (stack must be running):

```sh
cd services/auth-service    && npx tsx test.mts   # register/login/me
cd services/payment-service && npx tsx test.mts   # payment -> order status flip
```

> Behind a TLS-intercepting proxy? Drop its CA bundle at `blackbox/extra-ca.crt`
> (gitignored) — every Dockerfile picks it up for `npm install` if present.

## Run it — Kubernetes (kind)

```sh
cd blackbox/terraform/kind
terraform init && terraform apply        # or: kind create cluster --name blackbox --config kind-config.yaml
kubectl config use-context kind-blackbox

# nginx ingress controller for kind
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
kubectl wait -n ingress-nginx --for=condition=ready pod -l app.kubernetes.io/component=controller --timeout=120s

# build + load the 7 images
cd ../..
docker compose build
for svc in api-gateway auth-service product-service order-service payment-service realtime-service frontend; do
  docker tag blackbox-$svc blackbox/$svc:latest
  kind load docker-image blackbox/$svc:latest --name blackbox
done

kubectl apply -k k8s/
kubectl -n blackbox get pods -w    # wait for Ready, then open http://localhost
```

## ArgoCD (GitOps)

```sh
kubectl create namespace argocd
kubectl apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
# point argocd/application.yaml repoURL at this repo's remote, then:
kubectl apply -f argocd/
```

The `Application` auto-syncs `blackbox/k8s/` into the `blackbox` namespace
(prune + self-heal on).

## Terraform — AWS EKS (skeleton)

`terraform/eks/` holds a VPC + EKS (managed node group) + per-service ECR skeleton.
It is `terraform validate`/`plan` material only — not applied in this POC, and not
wired to CI image push (`ponytail:`).

## Layout

```
services/_shared/auth.ts   dependency-free JWT (HS256) sign/verify + middleware, shared by all services
services/<name>/           package.json, tsconfig.json, src/, Dockerfile (+ schema.sql for DB owners)
frontend/                  Vite + React + TS, served by nginx (proxies /api and /socket.io)
docker-compose.yml         4 Postgres + Redis + 6 services + frontend
k8s/                       namespace, secrets, StatefulSets, Deployments, ingress (kustomize)
terraform/kind/            local cluster   terraform/eks/  AWS skeleton
argocd/                    AppProject + auto-sync Application
```

## Deliberate shortcuts (`ponytail:`)

- Fake payment provider — `POST /payments` always succeeds.
- Shared HS256 `JWT_SECRET` + shared `INTERNAL_TOKEN` for service-to-service calls
  (no per-service keys / mTLS).
- Boot-time `CREATE TABLE IF NOT EXISTS` instead of a migration tool.
- 4 separate Postgres instances — the cost of database-per-service at POC scale.
- Committed dev-grade k8s Secret; EKS Terraform is a skeleton, never applied.
