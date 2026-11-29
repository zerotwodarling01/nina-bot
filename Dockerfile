FROM ghcr.io/zerotwodarling01/nina-bot-base:node24

WORKDIR /app

ENV NODE_ENV=production \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    npm_config_cache=/tmp/.npm

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

EXPOSE 8080

CMD ["node", "src/app.js"]
