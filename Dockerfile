FROM caddy:2-alpine

WORKDIR /srv/emp

COPY Caddyfile /etc/caddy/Caddyfile
COPY index.html manifest.webmanifest ./
COPY css ./css
COPY js ./js
COPY fonts ./fonts
COPY icons ./icons

ENV PORT=6767 \
    NAVIDROME_UPSTREAM=host.docker.internal:4533

EXPOSE 6767

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT}/" > /dev/null || exit 1
