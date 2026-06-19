FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# Install runtime dependencies first (better layer caching). The wallet login
# needs bs58 + tweetnacl, so without this step server.js crashes on require.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY public ./public

# Generate a self-signed TLS certificate so the app is served over HTTPS.
# Phantom (and all wallets) only work in a secure context (https:// or
# localhost), so remote IP access must use TLS. The browser will warn once for a
# self-signed cert; after "proceed" the page is https and the wallet works.
# Put your server's IP/domain in the SAN to reduce friction, e.g.:
#   docker build --build-arg TLS_SAN="IP:203.0.113.5" ...
ARG TLS_SAN="DNS:localhost,IP:127.0.0.1"
RUN apk add --no-cache openssl \
  && mkdir -p /certs \
  && openssl req -x509 -newkey rsa:2048 -nodes \
       -keyout /certs/key.pem -out /certs/cert.pem -days 3650 \
       -subj "/CN=dual-digits" -addext "subjectAltName=${TLS_SAN}" \
  && chown -R node:node /certs

ENV TLS_CERT=/certs/cert.pem
ENV TLS_KEY=/certs/key.pem

EXPOSE 3000

USER node

CMD ["npm", "start"]
