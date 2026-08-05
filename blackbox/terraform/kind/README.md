# kind clusters (local)

Creates two clusters on the shared `kind` docker network:
`blackbox-app` (the application, ingress on host 80/443) and
`blackbox-obs` (observability + ArgoCD, ingress on host 8080/8443).

```sh
terraform init
terraform apply
../../scripts/setup-clusters.sh   # ingress, metrics-server, cross-cluster DNS, ArgoCD
```

See `blackbox/README.md` for the full walkthrough.

Without Terraform:
`kind create cluster --name blackbox-app --config kind-app.yaml` and
`kind create cluster --name blackbox-obs --config kind-obs.yaml`.
