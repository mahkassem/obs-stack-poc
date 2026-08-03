# obs-stack-poc

Blackbox e-commerce microservices POC.

The whole stack lives in [`blackbox/`](blackbox/README.md) — 6 TypeScript
services + React frontend, Docker Compose (primary), Kubernetes manifests,
Terraform (kind + EKS skeleton), and ArgoCD. The original design doc is
[`INITIAL-PLAN.md`](INITIAL-PLAN.md).

Quick start:

```sh
cd blackbox
cp .env.example .env
docker compose up --build
# open http://localhost:8080
```
