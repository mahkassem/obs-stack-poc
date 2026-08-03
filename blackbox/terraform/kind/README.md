# kind cluster (local)

```sh
terraform init
terraform apply
kubectl config use-context kind-blackbox
```

Then install the nginx ingress controller and deploy the app — see
`blackbox/README.md` for the full Kubernetes walkthrough.

Without Terraform: `kind create cluster --name blackbox --config kind-config.yaml`.
