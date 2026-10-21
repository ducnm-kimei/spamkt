// `npm run gen -w @spamkt/api` (make gen): writes apps/api/openapi.json from the application,
// offline (document.ts). The npm script then formats it with the repository's Prettier, so the
// committed file passes `make lint` and two runs are byte-identical.
import { writeFile } from 'node:fs/promises';
import { createOpenApiDocument, serializeOpenApi } from './document.js';

const target = new URL('../../../openapi.json', import.meta.url);
await writeFile(target, serializeOpenApi(await createOpenApiDocument()));
