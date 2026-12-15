# Multi-stage build for minimal image size

# Stage 1: Build
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# Enable pnpm via corepack
RUN corepack enable && corepack prepare pnpm@10 --activate

# Install all dependencies (including devDependencies for build)
RUN pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Build the project
RUN pnpm run build

# Stage 2: Runtime
FROM node:22-alpine

WORKDIR /app

# Enable pnpm via corepack
RUN corepack enable && corepack prepare pnpm@10 --activate

# Copy package files
COPY package*.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# Install only production dependencies
RUN pnpm install --frozen-lockfile --prod && \
    pnpm store prune

# Copy built artifacts from builder stage
COPY --from=builder /app/dist ./dist

# Bundled UTCP manifest (generic access to all Simplifier endpoints)
COPY --from=builder /app/manifest ./manifest

# Set environment variables defaults
# 172.17.0.1 is localhost from docker, for debugging with a local Simplifier
ENV SIMPLIFIER_BASE_URL=http://172.17.0.1:8080
ENV NODE_ENV=production
ENV RUNNING_IN_DOCKER=true

# Run as non-root user for security
USER node

# MCP over stdio by default. Set MCP_TRANSPORT=http and MCP_HTTP_HOST=0.0.0.0 to serve
# Streamable HTTP on port 3000 (/mcp, /healthz); set MCP_HTTP_AUTH_TOKEN in that case.
ENV SIMPLIFIER_DOWNLOAD_DIR=/tmp/simplifier-downloads
EXPOSE 3000

LABEL io.modelcontextprotocol.server.name="io.github.simplifier-ag/simplifier-mcp"

# Start the MCP server
CMD ["node", "dist/index.js"]
