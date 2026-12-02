# syntax=docker/dockerfile:1

# The image serves a static `mint export` of the docs. The Mintlify CLI and its
# dependency tree only run at build time, so none of it ships: the runtime is
# node plus scripts/serve.mjs, which uses Node built-ins only. Mintlify pins
# transitive dependencies (zod 3.24.0 has no fixed 3.x release for
# CVE-2023-54404) that the image gate would otherwise block on.
#
# The deps and export stages run on the build platform: the export is
# platform independent, and running it once natively beats running it under
# emulation for every target platform.

# The Alpine release the runtime base image is built on. Its package indexes are
# read below; the runner stage fails its build when node:22-alpine moves to
# another release, so the move says to change this line too.
ARG ALPINE_BRANCH=v3.24

##########
# deps: resolve node_modules from the committed pnpm lockfile
##########
FROM --platform=$BUILDPLATFORM node:22-alpine AS deps
WORKDIR /app

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# Lock/manifest files first so this layer caches until deps actually change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

##########
# export: render every page to static HTML with the `mint` CLI
##########
FROM deps AS export

# Docs content: .mdx pages, docs.json navigation, images, logos, styles.
COPY . .

# Exercise the actual dependency-free runtime before publishing its export.
RUN node --test scripts/serve.test.mjs scripts/check_flow_parity.test.mjs scripts/build_changelog.test.mjs

# Changelog entries written as one file each under changelog/ go into the page
# here, so the export publishes one changelog and no entry file is served.
RUN node scripts/build_changelog.mjs --in-place

# The export also carries non-page repository files and Mintlify's own
# local-viewer launchers. Only web assets are kept: an allowlist of extensions
# (the set serve.mjs answers for; JSON only from the Next.js build under
# _next/) and no dotfiles, so a file added to the repository later is not
# served by default. URLs `mint dev` resolves without a page (docs.json
# redirects, directories without a page) go to /redirects.json beside the site
# for serve.mjs to answer; see scripts/export-redirects.mjs. Text assets are
# then stored gzipped (the OpenAPI pages are ~1 MB of HTML each and compress
# about 7:1); serve.mjs sends them with Content-Encoding: gzip.
RUN pnpm exec mint export --output /tmp/docs.zip \
 && mkdir /site \
 && unzip -q /tmp/docs.zip -d /site \
 && rm /tmp/docs.zip \
 && cd /site \
 && rm -rf serve.js scripts \
 && find . -mindepth 1 -name '.*' -prune -exec rm -rf {} + \
 && find . -type f ! \( -name '*.html' -o -name '*.css' -o -name '*.js' \
      -o -path './_next/*.json' -o -name '*.txt' -o -name '*.xml' -o -name '*.svg' \
      -o -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' -o -name '*.gif' \
      -o -name '*.webp' -o -name '*.ico' -o -name '*.woff' -o -name '*.woff2' \
      -o -name '*.ttf' -o -name '*.mp4' -o -name '*.webm' \
      -o -name '*.webmanifest' \) -delete \
 && find . -mindepth 1 -type d -empty -delete \
 && test -f index.html \
 && node /app/scripts/export-redirects.mjs /app/docs.json /site /redirects.json \
 && find . -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' \
      -o -name '*.json' -o -name '*.svg' -o -name '*.txt' -o -name '*.xml' \) \
      -exec gzip -9 {} +

##########
# alpine-indexes: Alpine's package indexes for ALPINE_BRANCH and the platform
# being built, as they are at build time. The runner's package upgrade
# bind-mounts them, so BuildKit keys that layer on their content: it re-runs as
# soon as Alpine publishes a package for that architecture (a CVE fix among
# them) and is served from the layer cache while nothing changed. Nothing from
# these stages ships. One stage per architecture, named by BuildKit's
# TARGETARCH and reading Alpine's name for it; a platform with no stage here
# fails the build rather than keying on another architecture's packages.
##########
FROM scratch AS alpine-indexes-amd64
ARG ALPINE_BRANCH
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/main/x86_64/APKINDEX.tar.gz /main/APKINDEX.tar.gz
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/community/x86_64/APKINDEX.tar.gz /community/APKINDEX.tar.gz

FROM scratch AS alpine-indexes-arm64
ARG ALPINE_BRANCH
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/main/aarch64/APKINDEX.tar.gz /main/APKINDEX.tar.gz
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/community/aarch64/APKINDEX.tar.gz /community/APKINDEX.tar.gz

FROM alpine-indexes-${TARGETARCH} AS alpine-indexes

##########
# runtime: static file server
##########
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    SITE_DIR=/app/site

# Every Alpine package fix published since node:22-alpine was built. The image
# applied none, so the site shipped whatever the node image carried:
# libssl3 and libcrypto3 3.5.9-r0 after Alpine had fixed CVE-2026-124709 in
# 3.5.9-r2, and the image gate blocked every build. Mounting alpine-indexes
# keeps the layer from being frozen in the layer cache the way an upgrade keyed
# on its own text is (ankra-frontend's, ankra-taaljx).
ARG ALPINE_BRANCH
RUN --mount=type=bind,from=alpine-indexes,target=/run/alpine-indexes \
    test "v$(cut -d. -f1,2 /etc/alpine-release)" = "${ALPINE_BRANCH}" \
      || { echo "The base image is Alpine $(cat /etc/alpine-release), not ${ALPINE_BRANCH}: set ALPINE_BRANCH at the top of this Dockerfile to its release." >&2; exit 1; } \
    && apk upgrade --no-cache

# Only node itself is needed. npm, npx, corepack and yarn are removed because
# each bundles its own dependency tree that the image gate scans.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Root-owned and read-only to the server; it runs as the image's `node` user
# (uid 1000, the uid the application's Deployment runs as).
COPY --from=export /site ./site
COPY --from=export /redirects.json ./redirects.json
COPY scripts/serve.mjs ./serve.mjs

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "serve.mjs"]
