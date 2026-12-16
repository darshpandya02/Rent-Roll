variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type    = string
  default = "dev"
}

variable "project" {
  type    = string
  default = "rent-roll"
}

variable "kubernetes_version" {
  type    = string
  default = "1.33"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "single_nat_gateway" {
  description = "true: one NAT gateway (about $33/month). false: one per AZ for AZ-independent egress."
  type        = bool
  default     = true
}

variable "endpoint_public_access_cidrs" {
  description = "Who can reach the Kubernetes API. Set to [\"<your-ip>/32\"]."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "node_instance_types" {
  type    = list(string)
  default = ["t3.medium"]
}

variable "node_capacity_type" {
  type    = string
  default = "ON_DEMAND"
}

variable "node_desired_size" {
  type    = number
  default = 2
}

variable "node_min_size" {
  type    = number
  default = 2
}

variable "node_max_size" {
  type    = number
  default = 4
}

variable "app_namespace" {
  description = "Kubernetes namespace of the booking service (k8s/base)."
  type        = string
  default     = "rent-roll"
}

variable "app_service_account" {
  type    = string
  default = "booking-api"
}

variable "alarm_email" {
  type    = string
  default = ""
}
