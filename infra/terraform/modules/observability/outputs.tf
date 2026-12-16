output "dashboard_name" {
  value = aws_cloudwatch_dashboard.booking.dashboard_name
}

output "dashboard_url" {
  value = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards:name=${aws_cloudwatch_dashboard.booking.dashboard_name}"
}

output "alarm_topic_arn" {
  value = aws_sns_topic.alarms.arn
}

output "alarm_names" {
  value = [
    aws_cloudwatch_metric_alarm.webhook_latency_p99.alarm_name,
    aws_cloudwatch_metric_alarm.payment_failure_rate.alarm_name,
    aws_cloudwatch_metric_alarm.webhook_signature_rejected.alarm_name,
  ]
}
