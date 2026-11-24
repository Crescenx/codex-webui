import { waitForProxy } from '../server/proxy-ready.ts';

const controller = new AbortController();
for (const event of ['SIGINT', 'SIGTERM'] as const) process.once(event, () => controller.abort());
try { await waitForProxy(process.env, controller.signal); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
