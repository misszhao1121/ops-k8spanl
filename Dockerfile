FROM node:22-alpine
WORKDIR /app
COPY package.json server.js k8s-api.js k8s-client.js ./
COPY public/ ./public/
COPY agent/ ./agent/
RUN mkdir -p /app/data/backups && chown -R node:node /app
USER node
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data DEMO_MODE=1 K8S_ALLOW_MUTATIONS=0
EXPOSE 3000
CMD ["node", "server.js"]
