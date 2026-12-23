FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY data ./data
RUN mkdir -p /app/var && chown node:node /app/var
USER node
ENV NODE_ENV=production PORT=3000 DATABASE_PATH=/app/var/twiggy.sqlite
EXPOSE 3000
CMD ["node", "src/server.js"]
