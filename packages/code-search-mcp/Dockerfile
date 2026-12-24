# Build from the repository root:
#   docker build -f packages/code-search-mcp/Dockerfile -t code-search-mcp .

# ── Stage 1: Build ──────────────────────────────────────────────────────
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
COPY packages/knowledge-core/package.json packages/knowledge-core/
COPY packages/code-search-mcp/package.json packages/code-search-mcp/
RUN npm ci

COPY packages/ packages/
RUN npm run build && npm prune --omit=dev

# ── Stage 2: Runtime ────────────────────────────────────────────────────
FROM node:22-alpine
RUN apk add --no-cache git curl
# Mounted repos belong to the host's uid; without this git refuses them
# ("dubious ownership") and change detection falls back to full re-indexes.
RUN git config --system --add safe.directory '*'

# Both packages and the production dependencies (tree-sitter WASM and the
# LanceDB native bindings are among them)
COPY --from=builder /app/ /app/

WORKDIR /app/packages/code-search-mcp

# Default: HTTP transport with auth
ENV CODE_SEARCH_TRANSPORT=streamable-http
ENV CODE_SEARCH_PORT=3100
ENV CODE_SEARCH_HOST=0.0.0.0
ENV CODE_SEARCH_AUTH_MODE=api-key
ENV CODE_SEARCH_EMBEDDING_PROVIDER=auto
ENV CODE_SEARCH_DATA_DIR=/data

# Persistent storage. With `--serve github:<org>`, also mount a volume at
# /root/.code-search to keep the org's clones across restarts.
VOLUME /data
VOLUME /repos

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -f http://localhost:3100/health || exit 1

ENTRYPOINT ["node", "dist/index.js"]
# Serve the repos mounted at /repos
CMD ["--serve", "/repos"]
