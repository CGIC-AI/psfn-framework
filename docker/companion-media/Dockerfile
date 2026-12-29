# Debian 13 provides FFmpeg's seekable fd: protocol for private inputs.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS tools
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg=7:7.1.6-0+deb13u1 \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -protocols | grep -qx '  fd' \
    && ffprobe -version >/dev/null

FROM tools
ARG SOURCE_REVISION=unknown
LABEL org.opencontainers.image.revision="${SOURCE_REVISION}"
WORKDIR /app
COPY --chmod=0644 docker/companion-media/server.mjs docker/companion-media/normalize.mjs ./
USER 999:999
CMD ["node", "server.mjs"]
