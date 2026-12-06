FROM node:24-slim
WORKDIR /app

COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci

COPY . .
RUN npm run build -w web

ENV PORT=4000 \
    DB_PATH=/data/interlock.db \
    WEB_DIST=/app/web/dist
VOLUME /data
EXPOSE 4000
CMD ["npm", "start", "-w", "server"]
