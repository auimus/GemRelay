import { fileURLToPath } from 'node:url';

export const iconPath = file => fileURLToPath(new URL('../../assets/icons/' + file, import.meta.url));
