# Dashboard and alarms over the booking service's EMF metrics (namespace
# RentRoll) and the Container Insights metrics for its namespace.

locals {
  dims = { Service = var.service, Environment = var.environment }
  # ["RentRoll", "<metric>", "Service", "booking-api", "Environment", "dev"]
  app = [var.metrics_namespace, "__METRIC__", "Service", var.service, "Environment", var.environment]
  m   = { for name in ["BookingsCreated", "PaymentsSucceeded", "PaymentsFailed", "BookingsRefunded", "BookingsCancelled", "WebhookDuplicates", "WebhookSignatureRejected", "WebhookProcessingLatency"] : name => [for v in local.app : v == "__METRIC__" ? name : v] }

  ci        = ["ContainerInsights", "__METRIC__", "ClusterName", var.cluster_name, "Namespace", var.k8s_namespace]
  ci_metric = { for name in ["pod_cpu_utilization", "pod_memory_utilization", "pod_number_of_container_restarts"] : name => [for v in local.ci : v == "__METRIC__" ? name : v] }
}

resource "aws_sns_topic" "alarms" {
  name = "${var.name}-alarms"
  tags = var.tags
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

resource "aws_cloudwatch_dashboard" "booking" {
  dashboard_name = "${var.name}-booking"
  dashboard_body = jsonencode({
    widgets = [
      {
        type = "metric", x = 0, y = 0, width = 12, height = 6
        properties = {
          title   = "Bookings and payments (per 5 min)"
          region  = var.aws_region
          stat    = "Sum"
          period  = 300
          view    = "timeSeries"
          metrics = [local.m.BookingsCreated, local.m.PaymentsSucceeded, local.m.PaymentsFailed, local.m.BookingsRefunded, local.m.BookingsCancelled]
        }
      },
      {
        type = "metric", x = 12, y = 0, width = 12, height = 6
        properties = {
          title  = "Webhook processing latency (ms)"
          region = var.aws_region
          period = 300
          view   = "timeSeries"
          metrics = [
            concat(local.m.WebhookProcessingLatency, [{ stat = "p50", label = "p50" }]),
            concat(local.m.WebhookProcessingLatency, [{ stat = "p99", label = "p99" }]),
          ]
          annotations = { horizontal = [{ label = "alarm", value = var.webhook_p99_threshold_ms }] }
        }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6
        properties = {
          title   = "Webhook duplicates and rejected signatures"
          region  = var.aws_region
          stat    = "Sum"
          period  = 300
          view    = "timeSeries"
          metrics = [local.m.WebhookDuplicates, local.m.WebhookSignatureRejected]
        }
      },
      {
        type = "metric", x = 12, y = 6, width = 12, height = 6
        properties = {
          title  = "Payment failure rate"
          region = var.aws_region
          period = 300
          view   = "timeSeries"
          metrics = [
            concat(local.m.PaymentsFailed, [{ id = "f", stat = "Sum", visible = false }]),
            concat(local.m.PaymentsSucceeded, [{ id = "s", stat = "Sum", visible = false }]),
            [{ expression = "IF((f+s) > 0, f/(f+s), 0)", label = "failed / (failed + succeeded)", id = "rate" }],
          ]
          yAxis = { left = { min = 0, max = 1 } }
        }
      },
      {
        type = "metric", x = 0, y = 12, width = 24, height = 6
        properties = {
          title   = "Pods in ${var.k8s_namespace} (Container Insights)"
          region  = var.aws_region
          stat    = "Average"
          period  = 300
          view    = "timeSeries"
          metrics = [local.ci_metric.pod_cpu_utilization, local.ci_metric.pod_memory_utilization, concat(local.ci_metric.pod_number_of_container_restarts, [{ stat = "Sum", yAxis = "right" }])]
        }
      },
    ]
  })
}

# Webhooks slow enough that Stripe may start timing out and retrying.
resource "aws_cloudwatch_metric_alarm" "webhook_latency_p99" {
  alarm_name          = "${var.name}-webhook-latency-p99"
  alarm_description   = "p99 Stripe webhook processing latency above ${var.webhook_p99_threshold_ms} ms for 3 of 5 minutes."
  namespace           = var.metrics_namespace
  metric_name         = "WebhookProcessingLatency"
  dimensions          = local.dims
  extended_statistic  = "p99"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = var.webhook_p99_threshold_ms
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# A spike in declines usually means a broken checkout or card testing.
resource "aws_cloudwatch_metric_alarm" "payment_failure_rate" {
  alarm_name          = "${var.name}-payment-failure-rate"
  alarm_description   = "More than ${var.payment_failure_rate_threshold * 100}% of payments failed over 15 minutes (with at least 10 attempts)."
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = var.payment_failure_rate_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags

  metric_query {
    id          = "rate"
    expression  = "IF((f+s) >= 10, f/(f+s), 0)"
    label       = "Payment failure rate"
    return_data = true
  }

  metric_query {
    id = "f"
    metric {
      namespace   = var.metrics_namespace
      metric_name = "PaymentsFailed"
      dimensions  = local.dims
      period      = 300
      stat        = "Sum"
    }
  }

  metric_query {
    id = "s"
    metric {
      namespace   = var.metrics_namespace
      metric_name = "PaymentsSucceeded"
      dimensions  = local.dims
      period      = 300
      stat        = "Sum"
    }
  }
}

# Many bad signatures in a row usually means the webhook secret was rotated in
# Stripe but not in the cluster, so every real event is being dropped.
resource "aws_cloudwatch_metric_alarm" "webhook_signature_rejected" {
  alarm_name          = "${var.name}-webhook-signature-rejected"
  alarm_description   = "10 or more Stripe webhooks rejected for bad signatures in 5 minutes."
  namespace           = var.metrics_namespace
  metric_name         = "WebhookSignatureRejected"
  dimensions          = local.dims
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}
