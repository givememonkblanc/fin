FROM oven/bun:1.2-slim AS web
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY scripts/build.ts scripts/build.ts
COPY src ./src
RUN bun run build

FROM rust:1-bookworm AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock build.rs ./
COPY native ./native
COPY --from=web /app/dist/web ./dist/web
RUN cargo build --locked --release --bin fin

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium chromium-sandbox fonts-noto-cjk \
    && rm -r /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 fin && install -d -m 700 -o fin -g fin /data
COPY --from=build /app/target/release/fin /usr/local/bin/fin
USER fin
WORKDIR /home/fin
ENV FIN_HOST=0.0.0.0 FIN_PORT=7900 FIN_DATA_DIR=/data
EXPOSE 7900
ENTRYPOINT ["/usr/local/bin/fin"]
