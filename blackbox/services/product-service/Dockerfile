# Build context is blackbox/ (see docker-compose.yml).
FROM node:20-alpine AS build
WORKDIR /app/services/product-service
COPY tsconfig.base.json /app/
COPY services/_shared /app/services/_shared
# extra-ca.cr[t] glob keeps the COPY optional: only present in dev envs behind a
# TLS-intercepting proxy (see blackbox/README.md).
COPY services/product-service/package.json extra-ca.cr[t] ./
RUN if [ -s ./extra-ca.crt ]; then npm config set -g cafile ./extra-ca.crt; fi && npm install
COPY services/product-service/tsconfig.json ./
COPY services/product-service/src ./src
RUN npx tsc && npm prune --omit=dev

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/services/product-service/node_modules ./node_modules
COPY --from=build /app/services/product-service/dist ./dist
COPY services/product-service/schema.sql ./schema.sql
EXPOSE 4002
CMD ["node", "dist/product-service/src/index.js"]
