locals {
  name         = "${var.project}-${var.environment}"
  cluster_name = "${var.project}-${var.environment}"
  tags         = { Project = var.project, Environment = var.environment }
}

module "network" {
  source = "../../modules/network"

  name               = local.name
  cluster_name       = local.cluster_name
  vpc_cidr           = var.vpc_cidr
  az_count           = 2
  single_nat_gateway = var.single_nat_gateway
  tags               = local.tags
}

module "eks" {
  source = "../../modules/eks"

  cluster_name                 = local.cluster_name
  kubernetes_version           = var.kubernetes_version
  private_subnet_ids           = module.network.private_subnet_ids
  public_subnet_ids            = module.network.public_subnet_ids
  endpoint_public_access_cidrs = var.endpoint_public_access_cidrs
  node_instance_types          = var.node_instance_types
  node_capacity_type           = var.node_capacity_type
  node_desired_size            = var.node_desired_size
  node_min_size                = var.node_min_size
  node_max_size                = var.node_max_size
  enable_container_insights    = true
  tags                         = local.tags
}

module "ecr" {
  source = "../../modules/ecr"

  name         = "${local.name}/booking-api"
  force_delete = true # dev only
  tags         = local.tags
}

# The booking service's own role (k8s ServiceAccount rent-roll/booking-api).
# Metrics normally reach CloudWatch through the agent's EMF listener, which uses
# the agent's role; this lets the app publish directly as a fallback, limited
# to its own metric namespace and log group.
resource "aws_cloudwatch_log_group" "app" {
  name              = "/rent-roll/${var.environment}/booking-api"
  retention_in_days = 30
  tags              = local.tags
}

data "aws_iam_policy_document" "booking_api" {
  statement {
    sid       = "PutAppMetrics"
    effect    = "Allow"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["RentRoll"]
    }
  }

  statement {
    sid       = "WriteAppLogs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.app.arn}:*"]
  }
}

module "booking_api_irsa" {
  source = "../../modules/irsa"

  name               = "${local.name}-booking-api"
  oidc_provider_arn  = module.eks.oidc_provider_arn
  oidc_issuer_url    = module.eks.oidc_issuer_url
  namespace          = var.app_namespace
  service_account    = var.app_service_account
  inline_policy_json = data.aws_iam_policy_document.booking_api.json
  tags               = local.tags
}

module "observability" {
  source = "../../modules/observability"

  name          = local.name
  aws_region    = var.aws_region
  cluster_name  = module.eks.cluster_name
  k8s_namespace = var.app_namespace
  environment   = var.environment
  alarm_email   = var.alarm_email
  tags          = local.tags
}
