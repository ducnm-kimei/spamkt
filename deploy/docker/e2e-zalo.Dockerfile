# DEV/TEST ONLY (S2-22a): the browser e2e of `make e2e-zalo` (scripts/smoke-zalo.sh --e2e) against the
# fake-SDK gateway; never real Zalo. The spec is copied in (no repository mount) and imports
# @playwright/test from the node_modules next to it. No trace, video or screenshot is kept.
FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /opt/e2e-zalo
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
COPY scripts/e2e-zalo/package.json scripts/e2e-zalo/package-lock.json ./
RUN npm ci
COPY scripts/e2e-zalo/*.spec.mjs ./
ENTRYPOINT ["npx", "playwright", "test", "--reporter=list", "--workers=1", "--retries=0", "--output=/tmp/e2e-results"]
