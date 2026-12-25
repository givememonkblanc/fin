FROM oven/bun:1.2-slim AS web
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY scripts/build.ts scripts/build.ts
COPY src ./src
RUN bun run build

FROM rust:1-bookworm AS build
ARG MANTA_VERSION=v0.2.0
ARG MANTA_LINUX_X64_SHA256=99ca4bae9edef4fa44fef9ed2d1ce3b7f2d014e8d12478fb7da3851dadd75e41
ARG TARGETARCH=amd64
WORKDIR /app
COPY Cargo.toml Cargo.lock build.rs ./
COPY native ./native
COPY --from=web /app/dist/web ./dist/web
RUN cargo build --locked --release --bin fin
# Bundle verified Manta CLI binary required by `fin` native ACP turns (`FIN_MANTA_BIN` / PATH).
RUN set -eu; \
    if [ "$TARGETARCH" != "amd64" ]; then \
      echo "Prebuilt Manta CLI Linux binary is currently x86_64 only (TARGETARCH=$TARGETARCH)" >&2; \
      exit 1; \
    fi; \
    curl -fsSL "https://github.com/givememonkblanc/manta/releases/download/${MANTA_VERSION}/manta-x86_64-unknown-linux-gnu.tar.gz" -o /tmp/manta.tar.gz; \
    echo "${MANTA_LINUX_X64_SHA256}  /tmp/manta.tar.gz" | sha256sum -c -; \
    mkdir -p /tmp/manta-unpack; \
    tar -xzf /tmp/manta.tar.gz -C /tmp/manta-unpack; \
    MANTA_BIN="$(find /tmp/manta-unpack -maxdepth 2 -type f -name manta | head -1)"; \
    install -m 0755 "$MANTA_BIN" /app/manta; \
    rm -rf /tmp/manta.tar.gz /tmp/manta-unpack

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium chromium-sandbox fonts-noto-cjk \
    && rm -r /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 fin && install -d -m 700 -o fin -g fin /data
COPY --from=build /app/target/release/fin /usr/local/bin/fin
COPY --from=build /app/manta /usr/local/bin/manta
RUN /usr/local/bin/manta --help >/dev/null
USER fin
WORKDIR /home/fin
ENV FIN_HOST=0.0.0.0 FIN_PORT=7900 FIN_DATA_DIR=/data FIN_MANTA_BIN=/usr/local/bin/manta
EXPOSE 7900
ENTRYPOINT ["/usr/local/bin/fin"]
