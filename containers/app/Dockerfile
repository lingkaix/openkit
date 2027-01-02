FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS retrieval-builder

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV RUST_VERSION=1.100.1
ENV CARGO_HOME="/usr/local/cargo"
ENV CARGO_BUILD_JOBS="1"
ENV RUSTUP_HOME="/usr/local/rustup"
ENV PATH="${CARGO_HOME}/bin:${PATH}"
# Keep generated dictionaries with Cargo artifacts so incremental cache hits retain their include_bytes! inputs.
ENV LINDERA_BUILD_DICTIONARY_CACHE_DIR="/build/target/lindera"
ARG TARGETARCH
WORKDIR /build
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates curl g++ python3 pkg-config xz-utils \
  && case "${TARGETARCH}" in \
       amd64) rustup_target=x86_64-unknown-linux-gnu; rustup_sha256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13 ;; \
       arm64) rustup_target=aarch64-unknown-linux-gnu; rustup_sha256=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125 ;; \
       *) exit 1 ;; \
     esac \
  && curl --proto '=https' --tlsv1.2 -fsSL "https://static.rust-lang.org/rustup/archive/1.29.4/${rustup_target}/rustup-init" -o /tmp/rustup-init \
  && echo "${rustup_sha256}  /tmp/rustup-init" | sha256sum -c - \
  && chmod 0755 /tmp/rustup-init \
  && /tmp/rustup-init -y --no-modify-path --default-toolchain "${RUST_VERSION}" --profile minimal \
  && rm /tmp/rustup-init \
  && rm -rf /var/lib/apt/lists/*
COPY scripts/install-security-tools.mjs scripts/security-tools.json /tmp/openkit-security-tools/
RUN node /tmp/openkit-security-tools/install-security-tools.mjs --tool cargo-auditable --directory /usr/local/bin
COPY Cargo.toml Cargo.lock ./
COPY packages/retrieval-kernel/ packages/retrieval-kernel/
COPY scripts/retrieval-dictionary.py scripts/retrieval-notices.py scripts/
RUN --mount=type=cache,target=/usr/local/cargo/registry,id=openkit-retrieval-registry-${TARGETARCH} \
    --mount=type=cache,target=/build/target,id=openkit-retrieval-target-${TARGETARCH} \
    python3 scripts/retrieval-dictionary.py --cache "${LINDERA_BUILD_DICTIONARY_CACHE_DIR}" --notice /out/licenses/IPADIC-COPYING \
  && cargo fetch --locked \
  && cargo auditable build --locked --offline --release -p retrieval-kernel \
  && strip target/release/retrieval-kernel \
  && cp target/release/retrieval-kernel /out/retrieval-kernel \
  && python3 scripts/retrieval-notices.py --output /out/licenses/crates

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS builder

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV PNPM_HOME="/pnpm"
ENV PATH="${PNPM_HOME}:${PATH}"

WORKDIR /build

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    git \
    g++ \
    libsqlite3-dev \
    make \
    python3 \
  && rm -rf /var/lib/apt/lists/*

RUN node --input-type=module -e 'import fs from "node:fs"; import {createHash} from "node:crypto"; const r=await fetch("https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz"); if(!r.ok) throw Error("Corepack download failed"); const b=Buffer.from(await r.arrayBuffer()); if(createHash("sha512").update(b).digest("hex")!=="514c0655b4f1ef3deda2b51d2625ee957ca16d4e53d4a0a95da984e6897408ea0ed7bf9bae97f6ea3cb97a166f1b42e8e2d8f6291235fdcee8424858196ad38b") throw Error("Corepack checksum mismatch"); fs.writeFileSync("/tmp/corepack.tgz",b);' \
  && npm install -g --offline --ignore-scripts --no-audit --no-fund /tmp/corepack.tgz \
  && rm /tmp/corepack.tgz \
  && corepack enable \
  && corepack prepare pnpm@10.34.10+sha512.d3f54fd81d194586d220d5aeb3989e627aa3cd0ad8a26162bae2a4a6e0a4178d5e99056d8d33f63034b0633da942c7f59f843baba3716a9837a826c9aaa01e4a --activate \
  && pnpm --version

COPY . .

RUN pnpm install --frozen-lockfile

RUN pnpm --filter @openkit/nanocore... --filter @openkit/web... --workspace-concurrency=1 build

# Deploy NanoCore directly from pnpm-lock.yaml and the local store without legacy re-resolution.
RUN pnpm --config.inject-workspace-packages=true --filter @openkit/nanocore deploy --prod --offline /deploy/nanocore

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runtime-base

ARG TARGETARCH

LABEL org.openkit.image="app"
LABEL org.openkit.smoke="/usr/local/bin/openkit-app-smoke"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV UV_THREADPOOL_SIZE="16"
ENV PNPM_HOME="/pnpm"
ENV PATH="${PNPM_HOME}:${PATH}"
ENV CADDY_HTTP_PORT="8080"
ENV OPENKIT_CORE_MODE="server"
ENV OPENKIT_BIND_HOST="127.0.0.1"
ENV OPENKIT_DATA_ROOT="/data/openkit"

WORKDIR /app/nanocore

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    ffmpeg \
    git \
    openssh-client \
    tini \
  && rm -rf /var/lib/apt/lists/*

# Keep Caddy independent of the older Debian package; verify each target's release archive.
RUN case "${TARGETARCH}" in \
      amd64) caddy_sha256=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb ;; \
      arm64) caddy_sha256=5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165 ;; \
      *) echo "Unsupported Caddy architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
  && node -e 'fetch(process.argv[1], {signal: AbortSignal.timeout(120000)}).then(async r => {if (!r.ok) throw Error("Caddy download failed"); require("node:fs").writeFileSync("/tmp/caddy.tar.gz", Buffer.from(await r.arrayBuffer()))}).catch(() => process.exit(1))' \
    "https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_${TARGETARCH}.tar.gz" \
  && echo "${caddy_sha256}  /tmp/caddy.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/caddy.tar.gz -C /usr/bin caddy \
  && mkdir -p /usr/share/licenses/caddy \
  && tar -xzf /tmp/caddy.tar.gz -C /usr/share/licenses/caddy LICENSE \
  && rm /tmp/caddy.tar.gz

RUN node --input-type=module -e 'import fs from "node:fs"; import {createHash} from "node:crypto"; const r=await fetch("https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz"); if(!r.ok) throw Error("Corepack download failed"); const b=Buffer.from(await r.arrayBuffer()); if(createHash("sha512").update(b).digest("hex")!=="514c0655b4f1ef3deda2b51d2625ee957ca16d4e53d4a0a95da984e6897408ea0ed7bf9bae97f6ea3cb97a166f1b42e8e2d8f6291235fdcee8424858196ad38b") throw Error("Corepack checksum mismatch"); fs.writeFileSync("/tmp/corepack.tgz",b);' \
  && npm install -g --offline --ignore-scripts --no-audit --no-fund /tmp/corepack.tgz \
  && rm /tmp/corepack.tgz \
  && corepack enable \
  && corepack prepare pnpm@10.34.10+sha512.d3f54fd81d194586d220d5aeb3989e627aa3cd0ad8a26162bae2a4a6e0a4178d5e99056d8d33f63034b0633da942c7f59f843baba3716a9837a826c9aaa01e4a --activate \
  && pnpm --version

COPY scripts/install-security-tools.mjs scripts/install-document-reader.mjs scripts/document-reader-tools.json /tmp/openkit-document-reader/
RUN node /tmp/openkit-document-reader/install-document-reader.mjs --directory /usr/local/bin \
  && rm -rf /tmp/openkit-document-reader

COPY --from=retrieval-builder /out/retrieval-kernel /usr/local/bin/retrieval-kernel
COPY --from=retrieval-builder /out/licenses/ /usr/local/share/licenses/retrieval-kernel/
COPY --from=builder /deploy/nanocore/ /app/nanocore/
COPY --from=builder /build/apps/web/dist/ /srv/web/
COPY Caddyfile /etc/caddy/Caddyfile
COPY containers/app/entrypoint.sh /usr/local/bin/openkit-app-entrypoint
COPY containers/app/smoke.sh /usr/local/bin/openkit-app-smoke
# COPY gives a directory that it must make the mode of the file, and then only root can enter it.
RUN install -d -m 0755 /usr/local/lib/openkit
COPY --chmod=0644 scripts/docker/check-installed-packages.mjs /usr/local/lib/openkit/check-installed-packages.mjs

RUN chmod +x /app/nanocore/dist/openkit-operator.js \
    /app/nanocore/dist/openkit-restore.js \
    /usr/local/bin/openkit-app-entrypoint \
    /usr/local/bin/openkit-app-smoke \
  && ln -s /app/nanocore/dist/openkit-operator.js /usr/local/bin/openkit-operator \
  && ln -s /app/nanocore/dist/openkit-restore.js /usr/local/bin/openkit-restore \
  && mkdir -p /data/openkit /srv/web

# Release identity is a file, not an image ENV. The App-update helper replays every old container Config.Env entry as --env, so an ENV identity from the previous image would override the new image after every update. See https://github.com/lingkaix/openkit/issues/239.
ARG OPENKIT_RELEASE_TAG
ARG OPENKIT_SOURCE_COMMIT
# A release build names the Worker image of the same release, so that a new installation needs no digest typed by hand.
ARG OPENKIT_WORKER_IMAGE
ARG OPENKIT_WORKER_IMAGE_PLATFORMS
RUN node -e 'const fs=require("node:fs"); const releaseTag=process.env.OPENKIT_RELEASE_TAG||null; const sourceCommit=process.env.OPENKIT_SOURCE_COMMIT||null; if(releaseTag===null&&sourceCommit===null) process.exit(0); const reference=process.env.OPENKIT_WORKER_IMAGE; const workerImage=reference?{reference,platforms:(process.env.OPENKIT_WORKER_IMAGE_PLATFORMS||"").split(" ").map((entry)=>{const [platform,digest]=entry.split("="); return {platform,digest};})}:undefined; fs.mkdirSync("/usr/local/lib/openkit",{recursive:true}); fs.writeFileSync("/usr/local/lib/openkit/release-identity.json", JSON.stringify({releaseTag,sourceCommit,workerImage})+"\n");'

EXPOSE 8080

# Probe both public surfaces through Caddy; Node supplies HTTP without a curl runtime dependency.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 CMD ["node", "-e", "Promise.all(['/','/api/health'].map(async path => {const r=await fetch('http://127.0.0.1:'+(process.env.CADDY_HTTP_PORT||8080)+path,{signal:AbortSignal.timeout(4000)}); if(!r.ok) throw Error(); const body=await r.text(); if(path==='/'&&!body.includes('<div id=\"root\">')) throw Error(); if(path==='/api/health'&&JSON.parse(body).status!=='ok') throw Error()})).catch(()=>process.exit(1))"]

ENTRYPOINT ["tini", "--", "/usr/local/bin/openkit-app-entrypoint"]

# Scan only the completed runtime's read-only filesystem, never this supplier stage's tools.
FROM runtime-base AS sbom
ARG TARGETARCH
ARG OPENKIT_SOURCE_COMMIT
COPY scripts/install-security-tools.mjs scripts/security-tools.json scripts/security-scan.mjs scripts/release-sbom.mjs scripts/release-sbom-names.mjs /tmp/openkit-security-tools/
RUN node /tmp/openkit-security-tools/install-security-tools.mjs --tool syft --directory /tmp/security-bin
RUN --network=none --mount=from=runtime-base,target=/image-root,ro \
    export PATH="/tmp/security-bin:${PATH}" \
  && sha_args=() \
  && if [ -n "${OPENKIT_SOURCE_COMMIT}" ]; then sha_args=(--sha "${OPENKIT_SOURCE_COMMIT}"); fi \
  && node /tmp/openkit-security-tools/release-sbom.mjs rootfs --root /image-root --id app \
       --platform "linux/${TARGETARCH}" "${sha_args[@]}" --output /out/app-sbom.cdx.json

FROM runtime-base AS runtime
COPY --from=sbom /out/app-sbom.cdx.json /app/security/sbom.cdx.json
