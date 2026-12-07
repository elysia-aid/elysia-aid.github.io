# Vault (PWA) image built from this public repository. The build context is the repository root.
#   docker build -f packages/vault/Dockerfile --build-arg VITE_SERVER_ORIGIN=https://aid.example.com -t aid-vault .
# VITE_SERVER_ORIGIN is baked into the CSP connect-src and the API address at build time; changing it needs a rebuild.
# On Railway, RAILWAY_GIT_COMMIT_SHA is the commit of this repository, so release.json names a commit you can check out here.
ARG NODE_IMAGE=node:22-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/vault/package.json packages/vault/
RUN corepack install && pnpm install --frozen-lockfile --filter @elysia-aid/vault...
COPY packages/shared packages/shared
COPY packages/vault packages/vault
ARG VITE_SERVER_ORIGIN
ARG RAILWAY_GIT_COMMIT_SHA
# Set to "1" only for development/test deployments (Pacifica testnet agent key screen). Leave it empty for production.
ARG VITE_PACIFICA_TESTNET=""
RUN test -n "$VITE_SERVER_ORIGIN" || (echo "VITE_SERVER_ORIGIN build arg is required" && exit 1)
RUN cd packages/vault \
  && BUILD_COMMIT="$RAILWAY_GIT_COMMIT_SHA" VITE_SERVER_ORIGIN="$VITE_SERVER_ORIGIN" VITE_PACIFICA_TESTNET="$VITE_PACIFICA_TESTNET" pnpm build \
  && if [ -n "$RAILWAY_GIT_COMMIT_SHA" ]; then BUILD_COMMIT="$RAILWAY_GIT_COMMIT_SHA" node scripts/release-manifest.mjs; else echo "commit unknown: release.json skipped"; fi \
  && node -e 'const fs=require("fs");const csp=fs.readFileSync("dist/csp.txt","utf8").trim();if(!csp||/["\n]/.test(csp))process.exit(1);const t=fs.readFileSync("deploy/Caddyfile","utf8");if(t.split("__CSP__").length!==2)process.exit(1);fs.writeFileSync("/Caddyfile",t.replace("__CSP__",csp))' \
  && rm dist/csp.txt

FROM caddy:2-alpine
COPY --from=build /Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/packages/vault/dist /srv
EXPOSE 8787
