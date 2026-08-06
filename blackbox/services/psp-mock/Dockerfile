# Build context is blackbox/ (see docker-compose.yml).
FROM node:20-alpine AS build
WORKDIR /app/services/psp-mock
COPY tsconfig.base.json /app/
COPY services/_shared /app/services/_shared
# extra-ca.cr[t] glob keeps the COPY optional: only present in dev envs behind a
# TLS-intercepting proxy (see blackbox/README.md).
COPY services/psp-mock/package.json extra-ca.cr[t] ./
RUN if [ -s ./extra-ca.crt ]; then npm config set -g cafile ./extra-ca.crt; fi && npm install
COPY services/psp-mock/tsconfig.json ./
COPY services/psp-mock/src ./src
RUN npx tsc && npm prune --omit=dev

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/services/psp-mock/node_modules ./node_modules
COPY --from=build /app/services/psp-mock/dist ./dist
EXPOSE 4006
CMD ["node", "dist/psp-mock/src/index.js"]
