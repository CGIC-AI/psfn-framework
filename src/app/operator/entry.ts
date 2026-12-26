import { startProcess } from '../startup/support/early-stop.js';

void startProcess(() => import('./main.js'));
