import { loadConfig } from './config.mjs';
import { openDb } from './db.mjs';
import { createFamilyServer } from './server.mjs';

const config = loadConfig();
const db = openDb(config.dbPath);
const server = createFamilyServer(config,db);
server.listen(config.port,config.bindHost,() => console.log('家庭用量服务已监听端口',server.address().port));
function shutdown() {
  process.off('SIGINT',shutdown);
  process.off('SIGTERM',shutdown);
  server.close(() => db.close());
}
process.once('SIGINT',shutdown);
process.once('SIGTERM',shutdown);
