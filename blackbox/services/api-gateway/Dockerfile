# Build context is blackbox/ (see docker-compose.yml).
FROM node:20-alpine AS build
WORKDIR /app/services/api-gateway
COPY tsconfig.base.json /app/
COPY services/_shared /app/services/_shared
# extra-ca.cr[t] glob keeps the COPY optional: only present in dev envs behind a
# TLS-intercepting proxy (see blackbox/README.md).
COPY services/api-gateway/package.json extra-ca.cr[t] ./
RUN if [ -s ./extra-ca.crt ]; then npm config set -g cafile ./extra-ca.crt; fi && npm install
COPY services/api-gateway/tsconfig.json ./
COPY services/api-gateway/src ./src
RUN npx tsc && npm prune --omit=dev

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/services/api-gateway/node_modules ./node_modules
COPY --from=build /app/services/api-gateway/dist ./dist
EXPOSE 4000
CMD ["node", "dist/api-gateway/src/index.js"]
