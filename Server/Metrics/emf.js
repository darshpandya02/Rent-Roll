// Application metrics in CloudWatch Embedded Metric Format (EMF).
//
// Each call writes one JSON line. CloudWatch turns the "_aws" block into metrics
// when the line lands in CloudWatch Logs as its own log event, and the CloudWatch
// agent does the same for lines sent to its EMF listener (TCP 25888). On EKS the
// CloudWatch Observability add-on runs that agent, and the Deployment points
// EMF_AGENT_ENDPOINT at it. Locally and on Vercel the lines just go to stdout.
//
// Spec: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html

const net = require("net");

const NAMESPACE = process.env.METRICS_NAMESPACE || "RentRoll";
const SERVICE = process.env.METRICS_SERVICE || "booking-api";
const ENVIRONMENT = process.env.METRICS_ENVIRONMENT || process.env.NODE_ENV || "development";

let sink = defaultSink();

function defaultSink() {
  if (process.env.METRICS_DISABLED === "true") return () => {};
  const endpoint = process.env.EMF_AGENT_ENDPOINT; // e.g. tcp://cloudwatch-agent.amazon-cloudwatch:25888
  const toStdout = (line) => process.stdout.write(line + "\n");
  if (!endpoint) return toStdout;
  const agent = tcpSink(endpoint);
  return (line) => {
    toStdout(line);
    agent(line);
  };
}

// Lazily connected, reconnecting TCP writer. Metrics are best effort: if the
// agent is down the line is still on stdout and the request is never blocked.
function tcpSink(endpoint) {
  const { hostname, port } = new URL(endpoint);
  let socket = null;
  return (line) => {
    if (!socket || socket.destroyed) {
      socket = net.createConnection({ host: hostname, port: Number(port) || 25888 });
      socket.on("error", () => socket && socket.destroy());
      socket.unref();
    }
    socket.write(line + "\n");
  };
}

function setSink(fn) {
  sink = fn || defaultSink();
}

// metrics: { MetricName: { value, unit } }, properties: extra searchable fields.
function emit(metrics, properties = {}) {
  const names = Object.keys(metrics);
  if (names.length === 0) return;
  const doc = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: NAMESPACE,
          Dimensions: [["Service", "Environment"]],
          Metrics: names.map((n) => ({ Name: n, Unit: metrics[n].unit || "Count" })),
        },
      ],
    },
    Service: SERVICE,
    Environment: ENVIRONMENT,
    ...properties,
  };
  for (const n of names) doc[n] = metrics[n].value;
  try {
    sink(JSON.stringify(doc));
  } catch (err) {
    // Never let metrics break a request.
  }
}

const count = (name, properties) => emit({ [name]: { value: 1, unit: "Count" } }, properties);

module.exports = {
  NAMESPACE,
  emit,
  setSink,
  bookingCreated: (props) => count("BookingsCreated", props),
  paymentSucceeded: (props) => count("PaymentsSucceeded", props),
  paymentFailed: (props) => count("PaymentsFailed", props),
  bookingRefunded: (props) => count("BookingsRefunded", props),
  bookingCancelled: (props) => count("BookingsCancelled", props),
  webhookDuplicate: (props) => count("WebhookDuplicates", props),
  webhookSignatureRejected: (props) => count("WebhookSignatureRejected", props),
  webhookLatency: (ms, props) =>
    emit({ WebhookProcessingLatency: { value: ms, unit: "Milliseconds" } }, props),
};
