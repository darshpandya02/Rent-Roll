# ---- control plane role ----

data "aws_iam_policy_document" "cluster_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "cluster" {
  name               = "${var.cluster_name}-cluster"
  assume_role_policy = data.aws_iam_policy_document.cluster_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "cluster" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSClusterPolicy"
}

# ---- worker node role ----

data "aws_iam_policy_document" "node_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "node" {
  name               = "${var.cluster_name}-node"
  assume_role_policy = data.aws_iam_policy_document.node_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy",
    "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
    # Lets you open a shell on a node through SSM instead of SSH keys.
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.node.name
  policy_arn = each.value
}

# ---- IRSA ----

data "tls_certificate" "oidc" {
  url = aws_eks_cluster.this.identity[0].oidc[0].issuer
}

resource "aws_iam_openid_connect_provider" "this" {
  url             = aws_eks_cluster.this.identity[0].oidc[0].issuer
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = [data.tls_certificate.oidc.certificates[0].sha1_fingerprint]
  tags            = var.tags
}

# CloudWatch agent + Fluent Bit (amazon-cloudwatch-observability add-on).
module "cloudwatch_agent_irsa" {
  source = "../irsa"
  count  = var.enable_container_insights ? 1 : 0

  name              = "${var.cluster_name}-cloudwatch-agent"
  oidc_provider_arn = aws_iam_openid_connect_provider.this.arn
  oidc_issuer_url   = aws_iam_openid_connect_provider.this.url
  namespace         = "amazon-cloudwatch"
  service_account   = "cloudwatch-agent"
  managed_policy_arns = [
    "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy",
    "arn:aws:iam::aws:policy/AWSXrayWriteOnlyAccess",
  ]
  tags = var.tags
}

# AWS Load Balancer Controller (installed with Helm, see README). Policy is the
# upstream iam_policy.json from the controller's v3.8.0 release.
module "lb_controller_irsa" {
  source = "../irsa"

  name               = "${var.cluster_name}-aws-lb-controller"
  oidc_provider_arn  = aws_iam_openid_connect_provider.this.arn
  oidc_issuer_url    = aws_iam_openid_connect_provider.this.url
  namespace          = "kube-system"
  service_account    = "aws-load-balancer-controller"
  inline_policy_json = file("${path.module}/policies/aws-load-balancer-controller.json")
  tags               = var.tags
}
