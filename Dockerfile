# ---- build the web client ----
FROM node:22-alpine AS client
WORKDIR /app
COPY server/cricket.js server/cricket.js
COPY client/package.json client/package-lock.json client/
RUN cd client && npm ci --no-audit --no-fund
COPY client client
RUN cd client && npm run build

# ---- runtime: API + WebSocket hub + simulator, serving the built client ----
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server server
COPY --from=client /app/client/dist client/dist
RUN mkdir -p .data && chown -R node:node /app
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/api/health" || exit 1
CMD ["node", "server/index.js"]
