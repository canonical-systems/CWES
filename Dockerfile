FROM node:20-alpine

WORKDIR /app

# Install Rust and cargo for the cargo check feedback loop (Pass 2b)
RUN apk add --no-cache rust cargo git

# Set CARGO_HOME to a writable temp directory (avoids permission issues)
ENV CARGO_HOME=/tmp/cargo-home

# Copy package manifests first for better layer caching
COPY package.json package-lock.json* ./

# Install all deps (including devDeps for TypeScript compiler)
RUN npm ci

# Copy source and build configuration
COPY tsconfig.json ./
COPY src/ ./src/

# Compile TypeScript, then prune dev deps
RUN npm run build && npm prune --omit=dev

# Runtime defaults
ENV PORT=3001
ENV NODE_ENV=production
# CARGO_CHECK_ENABLED is intentionally not set here — opt-in via runtime env

EXPOSE 3001

CMD ["node", "dist/server.js"]
