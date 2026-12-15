# Multi-stage ARM64 / x86_64 Rust build for Tracer
FROM rust:1.95-slim-bookworm AS builder

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates

RUN cargo build --release --bin ticketing-gateway --bin ediscovery-gateway --bin transfer-gateway

FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl poppler-utils pst-utils p7zip-full libemail-outlook-message-perl \
    sleuthkit ewf-tools tesseract-ocr tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 tracer

WORKDIR /app
COPY --from=builder /app/target/release/ticketing-gateway /usr/local/bin/ticketing-gateway
COPY --from=builder /app/target/release/ediscovery-gateway /usr/local/bin/ediscovery-gateway
COPY --from=builder /app/target/release/transfer-gateway /usr/local/bin/transfer-gateway
COPY web /app/web

RUN mkdir -p /data/ticketing /data/ediscovery /data/drop && chown -R tracer:tracer /data /app
USER tracer

EXPOSE 4001 4002 4003
CMD ["ticketing-gateway"]
