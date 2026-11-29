FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY vite.config.ts tsconfig*.json index.html admin.html ./
COPY client ./client
COPY shared ./shared
COPY public ./public
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY server ./server
COPY --from=build /app/shared ./shared
COPY scripts/password.mjs ./scripts/password.mjs
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3217
CMD ["node", "server/index.ts"]
