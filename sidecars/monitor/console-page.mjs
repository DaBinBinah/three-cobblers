import { readFileSync } from 'node:fs';

const FILE = new URL('./console.html', import.meta.url);

/** 首屏控制台：每次从硬盘读，改了页面刷新就能看到 */
export const renderConsole = () => readFileSync(FILE, 'utf8');
