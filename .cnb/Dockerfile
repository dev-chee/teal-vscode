FROM node:22-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends libarchive-tools \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@11.25.0
