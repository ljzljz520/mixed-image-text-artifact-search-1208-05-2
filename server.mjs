import { createApp } from './lib/server.mjs';

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';

const server = createApp();
server.listen(port, host, () => {
  console.log(`藏品检索窗已启动：http://${host}:${port}`);
  console.log('接口：GET /api/health · POST /api/batches · GET /api/batches/:id · GET /api/batches/:id/events · POST /api/query · POST /api/selftest');
});

const shutdown = (signal) => {
  console.log(`\n收到 ${signal}，正在关闭…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
