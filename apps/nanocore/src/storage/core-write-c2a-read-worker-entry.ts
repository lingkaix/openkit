import { parentPort } from 'node:worker_threads';
import { wireCoreWriteReadWorker } from './core-write-c2a-read-worker.js';

const port = parentPort;
if (port === null) throw new Error('Core write read worker must run as a worker thread.');

wireCoreWriteReadWorker(port);
