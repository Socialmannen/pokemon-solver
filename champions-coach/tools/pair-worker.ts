import { eliteEncoder } from '../src/elite-observation';
import type { SmogonSet } from '../src/smogon-priors';
import { playPair, type Job } from './paired-match';

self.onmessage = (event: MessageEvent<{ jobs: Job[]; priors?: SmogonSet[] }>) => {
  try {
    const encode = eliteEncoder(event.data.priors ?? []);
    const results = event.data.jobs.map(job => playPair(job, undefined, undefined, encode));
    self.postMessage({ results });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
};
