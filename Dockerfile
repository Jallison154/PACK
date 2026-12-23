# Pack — Docker build
# Multi-stage: build the Vite SPA with Node, serve the static output with Nginx.
# Vite embeds VITE_* variables at build time, so they must be passed as build args
# (see docker-compose.yml). Node 22 matches the "engines" requirement in package.json.
#
# Build stage uses a glibc-based image (not Alpine/musl): Vite 8 pulls in
# rolldown's platform-specific native binding as an optional dependency, which
# hits a known npm bug (npm/cli#4828) resolving optional deps on musl libc.

FROM node:22-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ARG VITE_APP_URL
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ARG VITE_MAPBOX_ACCESS_TOKEN
ARG VITE_BUILD_ID
ENV VITE_APP_URL=$VITE_APP_URL \
    VITE_SUPABASE_URL=$VITE_SUPABASE_URL \
    VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY \
    VITE_MAPBOX_ACCESS_TOKEN=$VITE_MAPBOX_ACCESS_TOKEN \
    VITE_BUILD_ID=$VITE_BUILD_ID

RUN npm run build

# Stable branch: patch updates only. nginx.conf needs 1.29.3 or newer.
FROM nginx:1.30-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
