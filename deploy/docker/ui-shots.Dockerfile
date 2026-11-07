# Fonts in this image differ from the user's machine: compare visually, not pixel by pixel.
FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /opt/ui-shots
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
COPY scripts/ui-shots/package.json scripts/ui-shots/package-lock.json ./
RUN npm ci
WORKDIR /repo
ENTRYPOINT ["node", "/repo/scripts/ui-shots/run.mjs"]
