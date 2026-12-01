FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs ./
ENV PUSH_HOST=127.0.0.1
ENV PUSH_PORT=58092
ENV PUSH_DATA_DIR=/data
EXPOSE 58092
CMD ["node", "server.mjs"]
