# syntax=docker/dockerfile:1.7
# Production image for the Rent&Roll booking API (Server/).
# Build from this directory:  docker build -t rent-roll-booking-api .

ARG NODE_VERSION=24

# ---- deps: production node_modules only ----
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ----
FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production \
    PORT=4000
WORKDIR /app

# tini reaps zombies and forwards SIGTERM so the server can drain on rollout.
RUN apk add --no-cache tini

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node Auth ./Auth
COPY --chown=node:node Controllers ./Controllers
COPY --chown=node:node Db ./Db
COPY --chown=node:node Metrics ./Metrics
COPY --chown=node:node Middleware ./Middleware
COPY --chown=node:node Models ./Models
COPY --chown=node:node Payments ./Payments
COPY --chown=node:node Routes ./Routes

# The official image ships an unprivileged "node" user (uid 1000).
USER node
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
