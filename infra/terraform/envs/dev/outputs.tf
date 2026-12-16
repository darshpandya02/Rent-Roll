output "cluster_name" {
  value = module.eks.cluster_name
}

output "kubeconfig_command" {
  value = "aws eks update-kubeconfig --region ${var.aws_region} --name ${module.eks.cluster_name}"
}

output "vpc_id" {
  value = module.network.vpc_id
}

output "nat_gateway_public_ips" {
  description = "Add these to the MongoDB Atlas IP access list."
  value       = module.network.nat_gateway_public_ips
}

output "ecr_repository_url" {
  value = module.ecr.repository_url
}

output "booking_api_irsa_role_arn" {
  description = "Goes in k8s/overlays/eks as the booking-api ServiceAccount role-arn."
  value       = module.booking_api_irsa.role_arn
}

output "lb_controller_role_arn" {
  description = "Role for the aws-load-balancer-controller Helm release."
  value       = module.eks.lb_controller_role_arn
}

output "cloudwatch_dashboard_url" {
  value = module.observability.dashboard_url
}

output "alarm_topic_arn" {
  value = module.observability.alarm_topic_arn
}
