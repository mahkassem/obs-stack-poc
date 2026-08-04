# obs-stack-poc

Blackbox e-commerce microservices POC.

The whole stack lives in [`blackbox/`](blackbox/README.md) — 6 TypeScript
services + React frontend, Docker Compose (primary), Kubernetes manifests,
Terraform (kind + EKS skeleton), and ArgoCD.

Documentation:

- [`blackbox/README.md`](blackbox/README.md) — quick start, observability tour, k8s/kind/ArgoCD walkthroughs
- [`docs/architecture.md`](docs/architecture.md) — services, data flow, events, observability wiring, deploy targets
- [`docs/api.md`](docs/api.md) — endpoint reference + websocket protocol
- [`docs/development.md`](docs/development.md) — dev loop, conventions, adding a service
- [`docs/running.md`](docs/running.md) — k8s/kind walkthrough, ArgoCD, HPA, using Grafana/Tempo/Loki/Prometheus, troubleshooting
- [`INITIAL-PLAN.md`](INITIAL-PLAN.md) — the original design doc (historical)

Quick start:

```sh
cd blackbox
cp .env.example .env
docker compose up --build
# open http://localhost:8080
```
