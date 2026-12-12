# Build separately, from a trusted dependency snapshot. No code or credentials baked in.
FROM node:26-bookworm-slim
RUN npm install -g pnpm@12.0.0
WORKDIR /opt/deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/eve.patch patches/eve.patch
RUN pnpm install --frozen-lockfile && sha256sum package.json pnpm-lock.yaml pnpm-workspace.yaml patches/eve.patch > SHA256SUMS
USER node
