FROM node:26.15.1-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json AGENTS.md *.ts ./
RUN install -d -o node -g node /data
USER node
CMD ["node", "server.ts"]
