FROM node:20-alpine

WORKDIR /app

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

EXPOSE 3001

CMD ["node", "dist/server.js"]
