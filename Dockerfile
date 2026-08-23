# ---------------------------------------------------------------------------
# Stage 1: compile TypeScript and install production node_modules
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: bundle SDF glyphs (KlokanTech Noto Sans, OFL-licensed) so labels
# work fully offline in self-hosted mode
# ---------------------------------------------------------------------------
FROM debian:bookworm-slim AS fonts
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /fonts
RUN curl -fsSL https://codeload.github.com/klokantech/klokantech-gl-fonts/tar.gz/refs/heads/master -o fonts.tgz \
    && tar -xzf fonts.tgz \
    && mv "klokantech-gl-fonts-master/KlokanTech Noto Sans Regular" "Noto Sans Regular" \
    && mv "klokantech-gl-fonts-master/KlokanTech Noto Sans Bold" "Noto Sans Bold" \
    && mv "klokantech-gl-fonts-master/KlokanTech Noto Sans Italic" "Noto Sans Italic" \
    && rm -rf fonts.tgz klokantech-gl-fonts-master

# ---------------------------------------------------------------------------
# Stage 3: runtime — the MapLibre Native prebuilt binary targets Ubuntu 24.04
# (glibc 2.39, ICU 74, libjpeg-turbo8) and needs an EGL/GL stack; xvfb
# provides a headless X display for the GPU-less GL context.
# ---------------------------------------------------------------------------
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libcurl4t64 libuv1t64 libjpeg-turbo8 libpng16-16t64 libwebp7 libicu74 libstdc++6 \
    libgl1 libegl1 libopengl0 libglx-mesa0 libgles2 \
    libx11-6 libxext6 libxrender1 xvfb \
    fontconfig fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1001 node \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

# Node 22 binary from the official image (built against older glibc, runs fine)
COPY --from=build /usr/local/bin/node /usr/local/bin/node

ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=fonts /fonts ./fonts
COPY styles ./styles
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

EXPOSE 8080
USER node
CMD ["./docker-entrypoint.sh"]
