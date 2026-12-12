import { fileURLToPath } from 'node:url';

export const applicationUrl = new URL('../../', import.meta.url);
export const applicationRoot = fileURLToPath(applicationUrl);
