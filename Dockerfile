FROM node:20-alpine

WORKDIR /app

# Install Rust/Cargo when CARGO_CHECK_ENABLED build-time flag is set.
# Usage: docker build --build-arg INSTALL_CARGO=true ...
ARG INSTALL_CARGO=false
RUN if [ "$INSTALL_CARGO" = "true" ]; then \
      apk add --no-cache rust cargo; \
    fi

# Copy package files first for better layer caching
COPY package.json package-lock.json* ./

RUN npm ci --omit=dev

# Copy source and compiled output
COPY tsconfig.json ./
COPY src/ ./src/

# Build TypeScript
RUN npm run build

# Runtime environment defaults
ENV PORT=3001
ENV NODE_ENV=production
# CARGO_CHECK_ENABLED defaults to false (opt-in)
ENV CARGO_CHECK_ENABLED=false
# Default CARGO_HOME for container builds
ENV CARGO_HOME=/tmp/cargo-home

EXPOSE 3001

CMD ["node", "dist/server.js"]
