// apps/api process entry: `node dist/main.js` (runtime image) and the dev image's SWC command on
// src/main.ts. It always starts the process of its APP_ROLE (the HTTP server, or the worker: relay
// + job processors, no port); tests import main() and createApp() from app.module.ts instead, so
// there is no "is this the entry?" guard that could silently do nothing.
import { main } from './app.module.js';

await main();
