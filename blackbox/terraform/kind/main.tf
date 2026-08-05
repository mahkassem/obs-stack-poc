terraform {
  required_version = ">= 1.5"
  required_providers {
    kind = {
      source  = "tehcyx/kind"
      version = "~> 0.6"
    }
  }
}

provider "kind" {}

# Two clusters on the shared `kind` docker network (the local stand-in for
# "same VPC"): blackbox-app runs the application, blackbox-obs runs the
# observability stack + ArgoCD. Cross-cluster wiring is done by
# ../../scripts/setup-clusters.sh after apply.
#
# App cluster ingress on host 80/443; obs cluster ingress on host 8080/8443
# (both can't bind host port 80).

resource "kind_cluster" "app" {
  name           = "blackbox-app"
  wait_for_ready = true

  kind_config {
    kind        = "Cluster"
    api_version = "kind.x-k8s.io/v1alpha4"

    node {
      role = "control-plane"

      kubeadm_config_patches = [
        "kind: InitConfiguration\nnodeRegistration:\n  kubeletExtraArgs:\n    node-labels: \"ingress-ready=true\"\n"
      ]

      extra_port_mappings {
        container_port = 80
        host_port      = 80
      }
      extra_port_mappings {
        container_port = 443
        host_port      = 443
      }
    }
  }
}

resource "kind_cluster" "obs" {
  name           = "blackbox-obs"
  wait_for_ready = true

  kind_config {
    kind        = "Cluster"
    api_version = "kind.x-k8s.io/v1alpha4"

    node {
      role = "control-plane"

      kubeadm_config_patches = [
        "kind: InitConfiguration\nnodeRegistration:\n  kubeletExtraArgs:\n    node-labels: \"ingress-ready=true\"\n"
      ]

      extra_port_mappings {
        container_port = 80
        host_port      = 8080
      }
      extra_port_mappings {
        container_port = 443
        host_port      = 8443
      }
    }
  }
}

output "app_context" {
  value = "kind-${kind_cluster.app.name}"
}

output "obs_context" {
  value = "kind-${kind_cluster.obs.name}"
}
