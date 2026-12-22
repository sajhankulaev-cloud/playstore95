FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --chown=node:node server.js package.json ./
USER node
EXPOSE 10000
CMD ["node","server.js"]
