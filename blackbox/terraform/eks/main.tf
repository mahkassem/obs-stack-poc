# ponytail: EKS skeleton, not wired to CI image push. `terraform validate`/`plan`
# only in the POC — applying costs real money and needs AWS credentials.
terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.region
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 20.0"

  cluster_name    = var.cluster_name
  cluster_version = "1.29"

  cluster_endpoint_public_access = true

  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.private_subnets

  eks_managed_node_groups = {
    default = {
      instance_types = ["t3.medium"]
      min_size       = 1
      max_size       = 3
      desired_size   = 2
    }
  }
}

# One ECR repo per service image (blackbox/<service>).
resource "aws_ecr_repository" "services" {
  for_each     = toset(var.services)
  name         = "blackbox/${each.key}"
  force_delete = true
}
