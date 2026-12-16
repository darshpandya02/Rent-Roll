variable "name" {
  description = "Prefix for dashboard, alarm and topic names."
  type        = string
}

variable "aws_region" {
  type = string
}

variable "cluster_name" {
  type = string
}

variable "k8s_namespace" {
  description = "Namespace the booking service runs in (for Container Insights widgets)."
  type        = string
  default     = "rent-roll"
}

variable "metrics_namespace" {
  description = "CloudWatch namespace the app publishes EMF metrics to."
  type        = string
  default     = "RentRoll"
}

variable "service" {
  description = "Value of the Service dimension on the app metrics."
  type        = string
  default     = "booking-api"
}

variable "environment" {
  description = "Value of the Environment dimension on the app metrics."
  type        = string
}

variable "alarm_email" {
  description = "Optional email subscribed to the alarm topic. Leave empty to skip."
  type        = string
  default     = ""
}

variable "webhook_p99_threshold_ms" {
  description = "Alarm when p99 webhook processing latency stays above this."
  type        = number
  default     = 1000
}

variable "payment_failure_rate_threshold" {
  description = "Alarm when failed / (failed + succeeded) exceeds this fraction."
  type        = number
  default     = 0.3
}

variable "tags" {
  type    = map(string)
  default = {}
}
