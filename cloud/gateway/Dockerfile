FROM node:22-alpine AS build
WORKDIR /app
COPY cloud/gateway/package.json cloud/gateway/package-lock.json ./
RUN npm ci
COPY cloud/gateway/tsconfig.json cloud/gateway/tsconfig.build.json ./
COPY cloud/gateway/src ./src
RUN npx tsc -p tsconfig.build.json

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY cloud/gateway/package.json cloud/gateway/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY schemas/planned /app/schemas/planned
RUN mkdir -p /data/keys && chown -R node:node /data
USER node
CMD ["node", "dist/index.js"]
