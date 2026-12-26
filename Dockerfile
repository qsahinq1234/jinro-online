# 人狼の村オンライン standalone
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY build.mjs ./
COPY client ./client
COPY server ./server
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# PORT is provided by the host (Render/Fly.io/Railway set it automatically).
ENV PORT=3000
COPY --from=build /app/public ./public
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/server.mjs"]
