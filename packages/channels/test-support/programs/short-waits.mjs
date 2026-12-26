// Loaded before a program under test: its pauses take a hundredth of their time, in the same order.

import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';

const wait = timers.setTimeout;
timers.setTimeout = (milliseconds, ...rest) => wait(milliseconds / 100, ...rest);
syncBuiltinESMExports();
