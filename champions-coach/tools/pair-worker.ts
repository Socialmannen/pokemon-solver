import { playPair, type Job } from './paired-match';

self.onmessage = (event: MessageEvent<Job[]>) => {
  try {
    const results = event.data.map(playPair);
    self.postMessage({ results });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
};
