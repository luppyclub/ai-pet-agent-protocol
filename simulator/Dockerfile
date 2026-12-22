FROM node:22-alpine AS build
WORKDIR /app
COPY simulator/package.json simulator/package-lock.json ./
RUN npm ci
COPY simulator/tsconfig.json ./
COPY simulator/src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY simulator/package.json simulator/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "dist/index.js"]
