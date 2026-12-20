FROM node:22.14.0-slim
WORKDIR /opt/family-telemetry
COPY --chown=node:node config.zh.json ./
COPY --chown=node:node src/ ./src/
ENV BIND_HOST=0.0.0.0 PORT=3088 DB_PATH=/data/family.db
USER node
EXPOSE 3088
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node","-e","require('node:http').get({hostname:'127.0.0.1',port:process.env.PORT,path:'/api/health',headers:{Host:process.env.REPORT_HOST}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node","src/index.mjs"]
