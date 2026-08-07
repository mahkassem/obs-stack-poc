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
- [`docs/load-testing.md`](docs/load-testing.md) — how to load test, and a log of every run: what broke, why, and the fix
- [`docs/running.md`](docs/running.md) — k8s/kind walkthrough, ArgoCD, HPA, using Grafana/Tempo/Loki/Prometheus, troubleshooting
- [`INITIAL-PLAN.md`](INITIAL-PLAN.md) — the original design doc (historical)
- [`docs/review/`](docs/review/README.md) — CTO-level architecture review: findings, HLD/LLD, roadmap, and the workload test suite in [`blackbox/load/`](blackbox/load/README.md)

Quick start:

```sh
cd blackbox
cp .env.example .env
docker compose up --build
# open http://localhost:8080
```
