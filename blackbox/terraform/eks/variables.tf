variable "region" {
  type    = string
  default = "us-east-1"
}

variable "cluster_name" {
  type    = string
  default = "blackbox"
}

variable "services" {
  type = list(string)
  default = [
    "api-gateway",
    "auth-service",
    "product-service",
    "order-service",
    "payment-service",
    "realtime-service",
    "frontend",
  ]
}
