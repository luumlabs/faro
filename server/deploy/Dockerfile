ARG NODE_IMAGE=node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
FROM --platform=$BUILDPLATFORM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS tunnel
WORKDIR /src/native/tsnet
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY native/tsnet/go.mod native/tsnet/go.sum ./
RUN go mod download
COPY native/tsnet/ ./
ARG TARGETARCH
RUN mkdir /tmp/faro-wireguard && go run -mod=readonly ./buildtools/wireguard-init.go go /tmp/faro-wireguard \
    && GOWORK=/tmp/faro-wireguard/go.work GOOS=linux GOARCH="$TARGETARCH" go build -buildvcs=false -mod=readonly -tags ts_omit_webclient -trimpath -ldflags="-s -w -buildid=" -o /out/faro-tsnet . \
    && bash check-no-webclient.sh /out/faro-tsnet

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS desktop-ui
WORKDIR /src
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY ui/package.json ui/package.json
COPY desktop/package.json desktop/package.json
COPY mobile/package.json mobile/package.json
COPY mobile/plugins/ mobile/plugins/
RUN npm ci --ignore-scripts --no-audit --no-fund --workspace @faro/ui
COPY LICENSE.md NOTICE.md TRADEMARKS.md THIRD_PARTY_NOTICES.md ./
COPY shared/ shared/
COPY ui/ ui/
RUN npm run build -w ui

# npm must install and exercise SQLite on the target architecture.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY server/package.json server/package.json
COPY server/deploy/linux-dependencies.json server/deploy/linux-dependencies.json
COPY server/scripts/prepare-linux-dependencies.mjs server/scripts/prepare-linux-dependencies.mjs
RUN node server/scripts/prepare-linux-dependencies.mjs /tmp/faro-linux-npm \
    && mv /tmp/faro-linux-npm/package*.json . && rmdir /tmp/faro-linux-npm \
    && npm ci --ignore-scripts --no-audit --no-fund \
    && node -e "const db = require('better-sqlite3')(':memory:'); db.prepare('select 1').get(); db.close()"
COPY shared/ shared/
COPY server/ server/
COPY scripts/licenses.mjs scripts/licenses.mjs
RUN npm --prefix server run build && node server/scripts/vendor.mjs --headless-linux
COPY desktop/licenses/GPL-3.0.txt desktop/licenses/GPL-3.0.txt
RUN find server/dist -name '*.map' -delete \
    && mkdir -p /out/server/mcp/proton/dist \
    && cp -r server/dist server/build/vendor/node_modules /out/server/ \
    && cp server/mcp/proton/dist/index.mjs /out/server/mcp/proton/dist/ \
    && node server/scripts/clean-package-metadata.mjs /out/server/node_modules
COPY LICENSE.md NOTICE.md TRADEMARKS.md THIRD_PARTY_NOTICES.md /out/
COPY --chmod=755 server/deploy/faro-server server/deploy/claude-login.command /out/bin/

# Inspect the shipped target files with the same native Go toolchain that built the tunnel.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS licenses
WORKDIR /src
RUN --mount=type=bind,from=build,source=/src,target=/src \
    --mount=type=bind,from=tunnel,source=/usr/local/go,target=/usr/local/go \
    --mount=type=bind,from=tunnel,source=/go/pkg/mod,target=/go/pkg/mod \
    --mount=type=bind,from=tunnel,source=/out,target=/tunnel \
    PATH="/usr/local/go/bin:$PATH" GOMODCACHE=/go/pkg/mod GOTOOLCHAIN=local \
    node scripts/licenses.mjs --strict --out /THIRD_PARTY_LICENSES.md --texts server/licenses/packages.json \
    --meta server:build/meta-server.json --meta server:build/meta-proton.json \
    --copied server/build/vendor/node_modules --copied server/build/vendor/bundled --go /tunnel/faro-tsnet

FROM ${NODE_IMAGE} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends libvips-tools \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out /opt/faro
COPY --from=tunnel /out/faro-tsnet /opt/faro/bin/faro-tsnet
COPY --from=licenses /THIRD_PARTY_LICENSES.md /opt/faro/THIRD_PARTY_LICENSES.md
COPY --from=tunnel /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=tunnel /usr/share/doc/ca-certificates/copyright /opt/faro/ca-certificates.COPYRIGHT
ENV PATH="/opt/faro/bin:$PATH" HOME=/var/lib/faro-data/home XDG_DATA_HOME=/var/lib/faro-data XDG_CONFIG_HOME=/var/lib/faro-keys FARO_TSNET_BIN=/opt/faro/bin/faro-tsnet SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
RUN ln -s /usr/local/bin/node /opt/faro/bin/node \
    && install -d -m 0700 -o node -g node /var/lib/faro-data/faro /var/lib/faro-data/home /var/lib/faro-keys/faro
VOLUME ["/var/lib/faro-data", "/var/lib/faro-keys"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["faro-server", "health"]
ENTRYPOINT ["faro-server"]
CMD ["serve"]

# Emit a Debian package from the exact payload exercised by the container tests.
FROM ${NODE_IMAGE} AS deb-input
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev openssl pkg-config libpipewire-0.3-dev \
    && rm -rf /var/lib/apt/lists/*
COPY --from=runtime /opt/faro /package/opt/faro
COPY server/deploy/debian/ /packaging/
COPY server/deploy/desktop/desktop_session.py /packaging/desktop_session.py
COPY --from=desktop-ui /src/ui/dist /packaging/ui
COPY desktop/build/icon.png /packaging/icon.png
COPY server/package.json /packaging/package.json
FROM deb-input AS deb-build
ARG FARO_DEB_CANDIDATE
RUN sh /packaging/build.sh /usr/local/bin/node /usr/local/LICENSE development

FROM scratch AS deb
COPY --from=deb-build /packages/ /

# This stage depends only on upstream sources and the runtime recipe. Build it once per architecture.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS release-node-build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      binutils ca-certificates clang-19 curl g++ lld-19 make ninja-build openssl perl python3 xz-utils \
    && rm -rf /var/lib/apt/lists/*
COPY server/deploy/node-runtime/toolchain.sh server/deploy/node-runtime/rust-*.sha256 /recipe/
RUN sh /recipe/toolchain.sh
COPY server/deploy/node-runtime/ /recipe/
ARG FARO_NODE_JOBS=3
RUN sh /recipe/build.sh

FROM scratch AS release-node
COPY --from=release-node-build /runtime/ /

FROM deb-input AS release-deb-build
COPY --from=release-node / /runtime/
COPY server/deploy/node-runtime/verify.mjs /packaging/verify-runtime.mjs
ARG FARO_DEB_CANDIDATE
RUN /runtime/node /packaging/verify-runtime.mjs "$(dpkg --print-architecture)" /runtime \
    && sh /packaging/build.sh /runtime/node /runtime/Node-LICENSE release

FROM scratch AS release-deb
COPY --from=release-deb-build /packages/ /

# Compose and an ordinary docker build produce the runnable image.
FROM runtime AS server
