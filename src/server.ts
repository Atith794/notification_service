import mongoose from 'mongoose';
import { loadConfig } from './config.js';
import { createTokenVerifier } from './auth.js';
import { initializeDatabase } from './models.js';
import { createRuntime } from './app.js';

async function main() {
  const config = loadConfig();
  const verify = await createTokenVerifier(config);
  await initializeDatabase(config.MONGODB_URI);
  const runtime = createRuntime(config, verify);
  await runtime.listen();
  console.log(`Notification service listening on port ${config.PORT}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await runtime.close();
    await mongoose.disconnect();
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => { void stop().catch(() => { process.exitCode = 1; }); });
  }
}
main().catch(async error => {
  console.error('Startup failed:', error instanceof Error ? error.message : 'Unknown error');
  console.log("Error:",error)
  await mongoose.disconnect();
  process.exitCode = 1;
});
