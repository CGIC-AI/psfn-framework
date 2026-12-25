import { startProcess } from '../startup/support/early-stop.js';

startProcess(() => import('./main.js'));
