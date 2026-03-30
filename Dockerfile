FROM oven/bun:1 AS base
WORKDIR /app

# Install dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Copy source
COPY index.ts ./
COPY public ./public

# DigitalOcean injects PORT env var
ENV PORT=8080
EXPOSE 8080

CMD ["bun", "run", "index.ts"]
