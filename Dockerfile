# Pack — Docker build
# Multi-stage: build the Vite SPA with Node, serve the static output with Nginx.
# Vite embeds VITE_* variables at build time, so they must be passed as build args
# (see docker-compose.yml). Node 22 matches the "engines" requirement in package.json.

FROM node:22-alpine AS build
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

FROM nginx:alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
