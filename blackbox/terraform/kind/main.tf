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

# Local cluster with host ports 80/443 mapped so the nginx ingress is reachable
# at http://localhost. Equivalent standalone config: kind-config.yaml.
resource "kind_cluster" "blackbox" {
  name           = var.cluster_name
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

variable "cluster_name" {
  type    = string
  default = "blackbox"
}

output "kubeconfig_context" {
  value = "kind-${kind_cluster.blackbox.name}"
}

output "endpoint" {
  value = kind_cluster.blackbox.endpoint
}
