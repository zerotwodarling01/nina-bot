FROM ghcr.io/zerotwodarling01/nina-bot-base:node24

WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

EXPOSE 8080

CMD ["npm", "start"]
