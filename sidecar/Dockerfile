FROM python:3.12-slim AS builder

WORKDIR /app

# Restart nudge: 2026-05-20

# requirements.txt is compiled from requirements.in and pins every package, so
# install exactly that file: --no-deps resolves nothing, and `pip check` in the
# final stage fails the build if the file is missing a dependency.
COPY requirements.txt ./
RUN pip install --no-cache-dir --no-deps --prefix=/install -r requirements.txt

FROM python:3.12-slim

# Runtime dependency: curl, for the health probe.
RUN apt-get update && \
    apt-get install -y --no-install-recommends curl && \
    rm -rf /var/lib/apt/lists/*

RUN addgroup --system --gid 1001 sidecar && \
    adduser --system --uid 1001 --ingroup sidecar sidecar

WORKDIR /app

COPY --from=builder /install /usr/local
RUN python -m pip check
COPY --chown=sidecar:sidecar src/ ./src/

ENV PYTHONUNBUFFERED=1
ENV PYTHONDONTWRITEBYTECODE=1

USER sidecar

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=8s --start-period=30s --retries=3 \
  CMD curl -sf http://localhost:8080/health || exit 1

CMD ["python", "-m", "src.main"]
