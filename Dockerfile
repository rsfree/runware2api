FROM node:22-slim

WORKDIR /app

# 只拷运行时需要的文件；无 npm 依赖（零依赖原生 Node HTTP 服务）。
# web/ 是 jimeng2api 风格的静态控制台（index.html + styles.css + app.js）。
COPY server.mjs convert.mjs ./
COPY web/ ./web/

ENV PORT=3000
EXPOSE 3000

# 容器内非 root 运行更稳；镜像本身不含任何 key。
USER node

CMD ["node", "server.mjs"]
