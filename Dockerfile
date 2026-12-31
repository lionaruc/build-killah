# syntax=docker/dockerfile:1

# act runs the workflows. It is compiled here so that the image works on amd64 and arm64.
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS act
ARG TARGETOS TARGETARCH
ARG ACT_VERSION=v0.2.99
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go install -trimpath -ldflags="-s -w" github.com/nektos/act@$ACT_VERSION \
 && mkdir /out && find /go/bin -type f -name act -exec mv {} /out/act \;

FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY src src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
RUN apk add --no-cache docker-cli git git-lfs tini
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
COPY --from=act /out/act /usr/local/bin/act
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/index.js"]
