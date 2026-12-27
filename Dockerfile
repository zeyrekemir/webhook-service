FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN mkdir /data && chown node /data
USER node
ENV DATABASE=/data/webhooks.db HOST=0.0.0.0
VOLUME /data
EXPOSE 8080
CMD ["node", "src/main.ts"]
