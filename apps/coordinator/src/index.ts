import { buildConfig } from './config.js';
import { createCoordinatorServer } from './server.js';

const config = buildConfig();
const server = createCoordinatorServer(config);

const { address, port } = await server.start();
console.log(`MultiCam Studio Coordinator running`);
console.log(`  Dashboard: ${address}`);
console.log(`  Device API: http://${config.lanHost}:${port}`);
console.log(`  Recordings: ${config.recordingsDir}`);

const shutdown = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
