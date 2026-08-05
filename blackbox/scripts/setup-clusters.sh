#!/usr/bin/env bash
# One-shot wiring for the two kind clusters (run after `terraform apply` in
# terraform/kind, idempotent — safe to re-run):
#   1. ingress-nginx on both clusters, metrics-server on the app cluster (HPAs)
#   2. CoreDNS hosts entries so each cluster resolves the other's node name
#      (kind puts both node containers on the shared `kind` docker network)
#   3. ArgoCD on the obs cluster + declarative registration of the app cluster
#   4. AppProject + the two Applications
set -euo pipefail
cd "$(dirname "$0")/.."

APP=kind-blackbox-app
OBS=kind-blackbox-obs
APP_NODE=blackbox-app-control-plane
OBS_NODE=blackbox-obs-control-plane

node_ip() { docker inspect -f '{{.NetworkSettings.Networks.kind.IPAddress}}' "$1"; }
APP_IP=$(node_ip "$APP_NODE")
OBS_IP=$(node_ip "$OBS_NODE")
echo "app node: $APP_NODE ($APP_IP)   obs node: $OBS_NODE ($OBS_IP)"

# --- 1. ingress-nginx (both) + metrics-server (app only, for the HPAs) ------
for ctx in "$APP" "$OBS"; do
  kubectl --context "$ctx" apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
done

kubectl --context "$APP" apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
kubectl --context "$APP" -n kube-system patch deployment metrics-server --type json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'

for ctx in "$APP" "$OBS"; do
  kubectl --context "$ctx" wait -n ingress-nginx --for=condition=ready pod \
    -l app.kubernetes.io/component=controller --timeout=180s
done

# --- 2. cross-cluster DNS: CoreDNS hosts entry for the peer node name -------
# Pods resolve via CoreDNS, which knows nothing about docker's embedded DNS,
# so we pin the peer's node container name to its IP on the `kind` network.
add_peer_dns() { # ctx peer_name peer_ip
  local ctx=$1 name=$2 ip=$3 corefile
  corefile=$(kubectl --context "$ctx" -n kube-system get cm coredns -o jsonpath='{.data.Corefile}')
  # drop a previously added block for this name (idempotence), then append
  corefile=$(printf '%s' "$corefile" | sed "/^$name:53 {/,/^}/d")
  corefile=$(printf '%s\n%s:53 {\n    hosts {\n        %s %s\n    }\n}\n' "$corefile" "$name" "$ip" "$name")
  kubectl --context "$ctx" -n kube-system create configmap coredns \
    --from-literal=Corefile="$corefile" --dry-run=client -o yaml | \
    kubectl --context "$ctx" -n kube-system apply -f -
  kubectl --context "$ctx" -n kube-system rollout restart deployment coredns
}
add_peer_dns "$APP" "$OBS_NODE" "$OBS_IP"
add_peer_dns "$OBS" "$APP_NODE" "$APP_IP"

# --- 3. ArgoCD on the obs cluster + app-cluster registration ----------------
kubectl --context "$OBS" create namespace argocd --dry-run=client -o yaml | kubectl --context "$OBS" apply -f -
kubectl --context "$OBS" apply --server-side -n argocd \
  -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl --context "$OBS" -n argocd wait --for=condition=ready pod \
  -l app.kubernetes.io/name=argocd-server --timeout=300s

# Declarative cluster registration (what `argocd cluster add` would create):
# creds from the kind *internal* kubeconfig, server = the node name ArgoCD can
# resolve thanks to the CoreDNS entry above.
KCFG=$(kind get kubeconfig --internal --name blackbox-app)
ca=$(printf '%s' "$KCFG" | awk '/certificate-authority-data/ {print $2}')
cert=$(printf '%s' "$KCFG" | awk '/client-certificate-data/ {print $2}')
key=$(printf '%s' "$KCFG" | awk '/client-key-data/ {print $2}')
kubectl --context "$OBS" -n argocd apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: cluster-blackbox-app
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: cluster
type: Opaque
stringData:
  name: blackbox-app
  server: https://$APP_NODE:6443
  config: |
    {"tlsClientConfig": {"caData": "$ca", "certData": "$cert", "keyData": "$key"}}
EOF

# --- 4. project + applications ----------------------------------------------
kubectl --context "$OBS" apply -f argocd/

echo
echo "Done. ArgoCD deploys k8s/app -> $APP and k8s/observability -> $OBS."
echo "Remember to build and load the app images into the app cluster:"
echo "  kind load docker-image blackbox/<svc>:latest --name blackbox-app"
echo "App: http://localhost   Grafana: http://grafana.localhost:8080   ArgoCD: kubectl --context $OBS -n argocd port-forward svc/argocd-server 8081:443"
