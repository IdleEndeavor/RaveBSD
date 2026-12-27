# The engine for the optional AI (llama.cpp, MIT): only its server and libraries, for the computer being built for.
ARG TARGETARCH
FROM scratch AS engine-amd64
ADD --checksum=sha256:20bc773e5520fd593df1cd7f51d9845f4b7e565296fbda940db739727358ba83 https://github.com/ggml-org/llama.cpp/releases/download/b13368/llama-b13368-bin-ubuntu-x64.tar.gz /llama.tar.gz
FROM scratch AS engine-arm64
ADD --checksum=sha256:d8d87879ea308f4f3e6bfcd2ed2b913e39da20d1da890958607be6aa51494580 https://github.com/ggml-org/llama.cpp/releases/download/b13368/llama-b13368-bin-ubuntu-arm64.tar.gz /llama.tar.gz
FROM engine-${TARGETARCH} AS engine-file
FROM node:24-slim AS engine
COPY --from=engine-file /llama.tar.gz /tmp/
RUN mkdir /llama && tar -xzf /tmp/llama.tar.gz -C /llama --strip-components=1 --no-same-owner --wildcards '*/llama-server' '*/libllama*' '*/libggml*' '*/libmtmd*' '*/LICENSE*'

# Not pinned by digest, so each release build gets the latest Node 24 and Debian security fixes.
# Debian 13 by name: the AI engine's arm64 build does not start on 12.
FROM node:24-trixie-slim
WORKDIR /app

# The browser is used for Z-Library searches without an account and for Anna's Archive. For a much
# smaller image without it, build with: docker compose build --build-arg WITH_BROWSER=0
ARG WITH_BROWSER=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json package-lock.json ./
RUN if [ "$WITH_BROWSER" = "1" ]; then \
        npm ci --omit=dev --ignore-scripts && npx playwright install --with-deps chromium && rm -rf /var/lib/apt/lists/*; \
    else \
        npm ci --omit=dev --omit=optional --ignore-scripts; \
    fi

# libgomp1 runs the AI engine, bsdtar unpacks .rar and .7z downloads.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 libarchive-tools && rm -rf /var/lib/apt/lists/*
COPY --from=engine /llama /opt/llama
ENV LLAMA_SERVER=/opt/llama/llama-server

# uBlock Origin Lite (GPL-3.0), the background browser's advert blocker. src/browser.js checks and unpacks it.
ADD --checksum=sha256:23786d6edc047dbb0705bfa23b1abaea564e0569baa8868599f858c35450ebb5 --chmod=644 https://github.com/uBlockOrigin/uBOL-home/releases/download/2026.1223.54/uBOLite_2026.1223.54.chromium.zip /app/ublock.zip
ENV UBLOCK_ZIP=/app/ublock.zip

COPY src ./src
COPY public ./public

# BUILD_ID is the git commit, passed in by the publish workflow. It is shown in the admin panel under System.
ARG BUILD_ID=
# HOME=/tmp: with PUID/PGID set to a user the image does not know, HOME would be /, which the browser cannot write to.
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data BOOKS_DIR=/books AUDIOBOOKS_DIR=/audiobooks BROWSER_IN_CONTAINER=1 BUILD_ID=$BUILD_ID HOME=/tmp
# /data holds settings and the shelf list, /books and /audiobooks hold the files, /downloads is shared with qBittorrent.
# /data/browser-profile is made here so a Docker volume put there (README, Troubleshooting) starts out writable,
# whatever PUID is set (sticky, like /tmp).
RUN mkdir -p /data/browser-profile /books /audiobooks /downloads && chown node:node /data /data/browser-profile /books /audiobooks /downloads && chmod 1777 /data/browser-profile
USER node
VOLUME ["/data", "/books", "/audiobooks"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://localhost:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Node keeps about 60 MB more after searches with its usual 16 MB for short-lived data; the smaller one costs about 2% processor time.
CMD ["node", "--max-semi-space-size=4", "src/server.js"]
