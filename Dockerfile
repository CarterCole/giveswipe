# GiveSwipe in one image: the server, its website, and the web build of the app
# (served under /app). The build context is the repo root:
#
#   docker build -t giveswipe .
#
# compose.yml (local demo) and deploy/compose.live.yml (public demo) build this.

# ---- web: export the Expo app as static files that live under /app ----------
FROM node:24-slim AS web
WORKDIR /build
ENV CI=1 EXPO_NO_TELEMETRY=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# Only what the app is built from, so a change under server/ does not redo the
# export. A new top-level source folder has to be added here.
COPY app.json app.config.js babel.config.js tsconfig.json types.ts ./
COPY app ./app
COPY assets ./assets
COPY components ./components
COPY constants ./constants
COPY hooks ./hooks
COPY lib ./lib
COPY plugins ./plugins
# EXPO_PUBLIC_API_URL=/ makes the app call the API on its own origin (/api/...);
# lib/api.ts strips the trailing slash. app.config.js turns EXPO_BASE_URL into
# the base path, so every script and asset URL in the export starts with /app/.
RUN EXPO_PUBLIC_API_URL=/ EXPO_BASE_URL=/app npx expo export --platform web --output-dir dist \
 && test -s dist/index.html \
 && test -s dist/giving.html \
 && grep -q '"/app/_expo/' dist/index.html

# ---- run: the server, with the export at server/public/app ------------------
FROM node:24-slim AS run
WORKDIR /srv/giveswipe/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server/tsconfig.json ./
COPY server/src ./src
COPY server/public ./public
COPY --from=web /build/dist ./public/app
# The SQLite database lives in /data. Mount a volume there to keep it.
RUN mkdir -p /data && chown node:node /data
ENV PORT=8787 DB_PATH=/data/giveswipe.db
VOLUME /data
EXPOSE 8787
USER node
# No curl in slim images, so node asks its own server.
HEALTHCHECK --interval=10s --timeout=4s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
