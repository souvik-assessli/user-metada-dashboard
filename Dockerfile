FROM oven/bun:1 AS base
WORKDIR /app

# Install dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Copy source
COPY index.ts ./
COPY public ./public

# Defaults — all overridable via DigitalOcean env vars
ENV PORT=8080
ENV CORS_ORIGIN=*
ENV DASHBOARD_TITLE="User Metadata Dashboard"
ENV MAX_USERS=1000
ENV MAX_ENTRIES_PER_USER=200
ENV API_KEY_PREFIX=whk_
ENV API_KEY_LENGTH=32
ENV CHALLENGE_TOKEN_LENGTH=48
ENV CHALLENGE_TIMEOUT_MS=10000

EXPOSE 8080

CMD ["bun", "run", "index.ts"]
