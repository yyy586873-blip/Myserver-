# Use Microsoft's Playwright image so Chromium and its Linux dependencies
# are already installed and match the exact Playwright npm package version.
FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json ./
RUN npm install --omit=dev \
    && node -e "const p=require('playwright'); console.log('Playwright Chromium:', p.chromium.executablePath())" \
    && test -x "$(node -e \"process.stdout.write(require('playwright').chromium.executablePath())\")"

COPY server.js ./server.js
COPY public ./public

EXPOSE 10000
CMD ["npm", "start"]
