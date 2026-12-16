# Rent & Roll

---

A project that has 3 types of users who can use the webapp to book cars on hourly basis.
The types of users are:

- A normal user,
- A subscription based user, and
- an admin

The admin channel can

- add cars
- change cars' details

A subscription user

- Gets a 40% discount on each booking

A user can

- Book a car based on it's availability

An anonymous user can

- Surf the entire site, view cars; but cannot book or view profile or bookings page

The users can search any bookings with the dynamic search bar.

---

HOW TO RUN:

1.  Clone this repository in your local folder

```
git clone "https://github.com/darshpandya02/Rent-Roll".
```

2.  open terminal and cd into Client folder

```
cd Client
```

3.  install all dependencies

```
npm i
```

4.  run the Client

```
npm start
```

5.  open another terminal, cd into server directory

```
cd Server
```

6.  install all dependencies

```
npm i
```

7.  run npm init for a package-json

```
npm init
```

8.  install nodemon

```
npm i nodemon
```

8.  run server

```
nodemon
```

Further notes -

Create a .env file in server and client to store secret keys and strings

Live Demo - https://rent-and-roll.vercel.app

Demo accounts (also shown on the login page):

| Role | Email | Password |
| --- | --- | --- |
| User | demo@rentroll.app | demo1234 |
| Subscriber (40% off) | subscriber@rentroll.app | demo1234 |
| Admin | admin@rentroll.app | admin1234 |

Payments are mocked in the demo; no card is charged. The contact form does not send email.

## Authentication

- **Google sign-in (OAuth 2.0 / OpenID Connect).** Authorization code flow with PKCE (S256), a `state` parameter
  against CSRF, and an OIDC `nonce` checked inside the ID token. The ID token signature, audience and
  `email_verified` claim are verified with `google-auth-library`. State, nonce and the PKCE verifier travel in a
  signed, httpOnly, 10 minute cookie, so no session store is needed on serverless. A Google account is matched on its
  stable `sub`, then linked to an existing account with the same verified email, otherwise a new account is created.
  The session token is handed back in the URL fragment so it never appears in server logs.
- **Email and password.** Passwords are hashed with bcrypt and never returned by the API. Accounts created before
  hashing was added are re-hashed on their next successful login. Unknown emails are compared against a dummy hash
  so response time does not reveal which accounts exist.
- **Sessions and authorization.** The API issues 2 hour HS256 JWTs. Booking, profile and user routes require a
  session, fleet changes and the user list require an admin, users can only read or edit their own profile, and a
  booking is always recorded against the signed-in user rather than whatever the client sends.

Configuration (Vercel project or `Server/.env`):

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Secret for signing sessions (required in production) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth client from Google Cloud Console. The Google button is hidden until both are set |
| `APP_URL` | Public origin, e.g. `https://rent-and-roll.vercel.app`. The OAuth redirect URI is `APP_URL/api/auth/google/callback` |

Tests: `cd Server && npm test` runs 28 tests against an in-memory MongoDB: the 13 auth tests (hashing, the
legacy password upgrade, route authorization, booking ownership, and the Google callback with PKCE, state, nonce,
unverified email and account linking, with only Google's token endpoint stubbed), plus the payment, webhook, metrics
and health tests and a 210-transaction run of the webhook consistency harness described below.

Deployment: Vercel serves the CRA build from `Client/build` and runs the Express app from `Server/` as a
serverless function at `/api` (see `vercel.json` and `api/index.js`). Set `MONGODB_URI` in the Vercel project.

## Cloud deployment

The public demo still runs on Vercel exactly as described above. Next to it, the repo now has everything needed to
run the booking service (`Server/`) as a long-running container on AWS EKS: Terraform for the network, cluster and
registry, a Dockerfile, Kubernetes manifests, CloudWatch metrics, and a real Stripe payment flow driven by webhooks.

**Honest status:** I wrote the infrastructure code in 2026. It passes `terraform fmt -check`, `terraform init
-backend=false` and `terraform validate`, and the container and manifests have been run in a local kind cluster, but
it has **not been applied to an AWS account yet**. Nothing below has run on real EKS, and no real Stripe account was
used. The webhook numbers further down come from signed test events, not Stripe test-mode payments.

### Architecture

```
                    Stripe ──webhooks──┐
                                       v
 browser ──> ALB (AWS Load Balancer Controller, public subnets)
                 │   /api/*, /webhooks/*, /healthz
                 v
        ┌──────────── EKS cluster (private subnets, 2 AZs) ─────────────┐
        │  Deployment booking-api (2-6 pods, HPA on CPU, PDB)            │
        │    ServiceAccount booking-api ── IRSA role (metrics/logs only) │
        │    stdout ──> Fluent Bit ──> CloudWatch Logs                   │
        │    EMF over TCP 25888 ──> CloudWatch agent ──> RentRoll metrics │
        │  add-ons: vpc-cni, kube-proxy, coredns, metrics-server,         │
        │           amazon-cloudwatch-observability (Container Insights)  │
        └────────────────────────────────────────────────────────────────┘
                 │ egress through the NAT gateway
                 v
          MongoDB Atlas (MONGODB_URI)              images: ECR
```

- `infra/terraform/modules/network`: VPC, a public and a private /20 subnet in each of 2 AZs, internet gateway,
  NAT gateway (one shared by default, one per AZ with `single_nat_gateway = false`), route tables, and the
  `kubernetes.io/role/elb`, `kubernetes.io/role/internal-elb` and `kubernetes.io/cluster/<name>` subnet tags the load
  balancer controller looks for.
- `modules/eks`: cluster and node IAM roles, the EKS cluster (API access entries, KMS envelope encryption for
  Secrets, control plane logs with a retention policy), a managed node group in the private subnets, the IAM OIDC
  provider for IRSA, IRSA roles for the CloudWatch agent and the AWS Load Balancer Controller (upstream v3.8.0
  policy), and the add-ons listed above. The CloudWatch Observability add-on is configured with enhanced Container
  Insights and an EMF listener.
- `modules/irsa`: one IAM role trusted by one Kubernetes service account. Used three times.
- `modules/ecr`: immutable tags, scan on push, lifecycle rules for untagged and old images.
- `modules/observability`: the `rent-roll-dev-booking` dashboard (bookings, payments, refunds, cancellations, webhook
  latency p50/p99, duplicates, rejected signatures, failure rate, pod CPU/memory/restarts) and three alarms to an SNS
  topic: webhook p99 latency, payment failure rate (only once there are at least 10 attempts in the window), and a
  burst of rejected webhook signatures, which usually means the webhook secret was rotated in Stripe but not here.
- `envs/dev` puts these together, plus the booking service's own IRSA role, which may only call
  `cloudwatch:PutMetricData` for the `RentRoll` namespace and write to its own log group. Remote state is a
  commented-out S3 block in `backend.tf`.

### Booking payments and Stripe webhooks

With `PAYMENTS_MODE=stripe`, `POST /api/bookings/bookcar` saves the booking as `pending_payment`, holds the car's
time slot, creates a PaymentIntent (with an idempotency key per booking and the booking id in its metadata), and
returns the `clientSecret`. From then on only `POST /webhooks/stripe` (or `/api/webhooks/stripe` on Vercel) changes
the booking:

| Event | Moves the booking from | To |
| --- | --- | --- |
| `payment_intent.succeeded` | pending_payment, payment_failed (retry worked) | confirmed |
| `payment_intent.payment_failed` | pending_payment | payment_failed |
| `payment_intent.canceled` | pending_payment, payment_failed | cancelled |
| `charge.refunded` | pending_payment, payment_failed, confirmed | refunded |

- The signature is checked over the raw request body with `stripe.webhooks.constructEvent`. The route parses the
  raw body itself and is mounted before `express.json()`.
- Every event id is claimed in a `processed_stripe_events` collection with a unique index before anything happens.
  A redelivery fails the insert and is answered as a duplicate. A delivery that arrives while the same event is still
  being processed gets a 409 so Stripe retries it later. If processing throws, the claim is removed so the retry can
  run.
- Each transition is one conditional `findOneAndUpdate` on the allowed starting states, so a late `payment_failed`
  can't undo `confirmed`, a refund that arrives before its success event still wins, and nothing leaves `refunded`
  or `cancelled`. The car's slot is released for failed, cancelled and refunded bookings and re-held if a retry
  succeeds.
- An event is only matched to a booking through its PaymentIntent id. The metadata booking id is ignored when it
  points at a booking tied to a different PaymentIntent.

Without `PAYMENTS_MODE=stripe` (the Vercel demo today) bookings are confirmed immediately and no card is charged,
same as before. Stripe has to be switched on explicitly, so a leftover key in an environment can't put the demo into
a payment flow the frontend doesn't finish. The React app doesn't have the Stripe Elements step yet, so the
Stripe flow can only be driven through the API for now.

### Webhook consistency results

`cd Server && npm run webhooks:consistency` creates bookings through the real `bookcar` endpoint (PaymentIntent ids
are made up locally instead of calling Stripe), then sends Stripe-shaped events signed with a test webhook secret
(`stripe.webhooks.generateTestHeaderString`) to the real webhook endpoint, 12 transactions at a time so deliveries
for different bookings interleave. It covers 14 scenarios: plain success, sequential and concurrent duplicates,
failure, failure then a successful retry, the retry's success arriving before the failure, cancellation (in and out
of order), refunds (including a refund delivered before its success event, and refunds mixed with duplicates), a
tampered body with a valid signature, and an abandoned checkout. It then checks each booking's stored status, the
number of transitions applied to it, and the car's slot against the expected result, and reconciles the processed
event store and the emitted metrics with what was sent. The report is
[`Server/tests/results/webhook_consistency.json`](Server/tests/results/webhook_consistency.json).

Last run (seed 20231101, in-memory MongoDB):

| | |
| --- | --- |
| Transactions | 280 (20 per scenario) |
| Distinct events | 460 |
| Webhook requests | 700 |
| Accepted deliveries | 640, of which 180 were duplicates |
| Transactions delivered out of order | 80 |
| Tampered requests rejected | 20 |
| Concurrent duplicates answered 409 and retried | 40 |
| Final states | 120 confirmed, 80 refunded, 40 cancelled, 20 payment_failed, 20 pending_payment |
| Bookings in the wrong state | 0 |

All global checks passed too: each event was recorded once, no claim was left in `processing`, the delivery count in
the store matched what was sent, and the metric totals (280 `BookingsCreated`, 160 `PaymentsSucceeded`, 60
`PaymentsFailed`, 80 `BookingsRefunded`, 40 `BookingsCancelled`, 180 `WebhookDuplicates`, 20
`WebhookSignatureRejected`) matched the transitions the state machine should have made. As a sanity check that the
harness can fail, I temporarily let `payment_failed` override `confirmed` and the run reported 20 mismatches.
The report also has webhook latency percentiles, but the harness and the server share one Node process on a laptop,
so treat those as a smoke signal, not a benchmark.

To repeat this against real Stripe test mode (I haven't done this yet, it needs test keys):

```bash
stripe login
stripe listen --forward-to localhost:4000/webhooks/stripe     # prints a whsec_... secret

cd Server
PAYMENTS_MODE=stripe STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
  MONGODB_URI=mongodb://localhost:27017/rentroll npm start

# create a booking through the API (one per case); the response has paymentIntentId, then:
stripe payment_intents confirm pi_... --payment-method pm_card_visa             # -> confirmed
stripe payment_intents confirm pi_... --payment-method pm_card_chargeDeclined   # -> payment_failed
stripe refunds create --payment-intent pi_...                                   # -> refunded
stripe events resend evt_...                                                    # duplicate, ignored
```

On EKS, point a webhook endpoint in the Stripe dashboard at `https://<alb-host>/webhooks/stripe` and put its signing
secret in the `booking-api-secrets` Secret.

### Running it in kind

```bash
brew install kind     # plus Docker Desktop
./k8s/kind-smoke.sh   # KEEP=1 leaves the cluster up
```

The script builds the image, creates a kind cluster, loads the image, applies `k8s/overlays/kind` (the base
manifests plus a throwaway MongoDB and local-only secrets), and goes through a port-forward to check `/healthz`,
`/readyz`, register and login, adding a car as admin, booking it, listing the booking, fetching it by id, the held
slot, a signed webhook, the same webhook again (flagged as a duplicate), an unsigned webhook (400), and the EMF lines
in the pod log. Then it deletes the cluster. All of those checks passed on my machine, with the pod running as uid
1000 on a read-only root filesystem. The Ingress and HPA objects get created in kind but do nothing there, since
there is no load balancer controller or metrics-server.

### Applying to AWS

Needs an AWS account, the AWS CLI, Terraform >= 1.6, kubectl and Helm.

```bash
cd infra/terraform/envs/dev
cp terraform.tfvars.example terraform.tfvars     # set endpoint_public_access_cidrs to your IP
terraform init
terraform plan -out tfplan
terraform apply tfplan                           # roughly 15-20 minutes, mostly the cluster
$(terraform output -raw kubeconfig_command)

# load balancer controller
helm repo add eks https://aws.github.io/eks-charts
helm install aws-load-balancer-controller eks/aws-load-balancer-controller -n kube-system \
  --set clusterName=$(terraform output -raw cluster_name) \
  --set region=us-east-1 --set vpcId=$(terraform output -raw vpc_id) \
  --set serviceAccount.name=aws-load-balancer-controller \
  --set serviceAccount.annotations."eks\.amazonaws\.com/role-arn"=$(terraform output -raw lb_controller_role_arn)

# image (nodes are x86, so build for amd64 on an Apple Silicon Mac)
ECR=$(terraform output -raw ecr_repository_url)
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "${ECR%%/*}"
docker build --platform linux/amd64 -t "$ECR:0.1.0" ../../../../Server && docker push "$ECR:0.1.0"

# app: fill ACCOUNT_ID / role ARN / certificate in k8s/overlays/eks, create the Secret, apply
kubectl create namespace rent-roll
kubectl -n rent-roll create secret generic booking-api-secrets \
  --from-literal=MONGODB_URI='mongodb+srv://...' --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=STRIPE_SECRET_KEY=sk_test_... --from-literal=STRIPE_WEBHOOK_SECRET=whsec_...
kubectl apply -k ../../../../k8s/overlays/eks
kubectl -n rent-roll get ingress booking-api    # ALB hostname
```

Add the NAT gateway IP (`terraform output nat_gateway_public_ips`) to the Atlas access list. `terraform destroy`
removes everything. Delete the Ingress first so the controller removes the ALB, otherwise the VPC can't be deleted.

Rough monthly cost for `envs/dev` as configured, from AWS's published on-demand prices for us-east-1 (my
arithmetic, not a bill; check the pricing calculator before applying):

| Item | Approx. per month |
| --- | --- |
| EKS control plane ($0.10/hour) | $73 |
| 2 x t3.medium nodes ($0.0416/hour each) | $61 |
| NAT gateway ($0.045/hour, plus $0.045/GB processed) | $33 + data |
| Application Load Balancer (once the Ingress exists) | about $16 + LCUs |
| 2 x 30 GB gp3 node volumes | $5 |
| **Total before CloudWatch and data transfer** | **about $190** |

Container Insights, log ingestion and custom metrics are billed on top, depending on volume. The biggest savings are
`node_capacity_type = "SPOT"` and running `terraform destroy` when the cluster isn't needed.

### CI

`.github/workflows/ci.yml` runs the server tests and the 280-transaction consistency report (uploaded as an
artifact), `terraform fmt -check`, `init -backend=false` and `validate`, a Docker build with a `/healthz` check on
the built container, and a render of both kustomize overlays. It has no AWS or Stripe credentials and doesn't
deploy anything.
