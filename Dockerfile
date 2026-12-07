FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY package.json tsconfig.json tsconfig.build.json ./
RUN pnpm install --ignore-scripts
COPY src ./src
COPY scripts ./scripts
RUN pnpm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
EXPOSE 3460
CMD ["node", "dist/src/main.js"]
