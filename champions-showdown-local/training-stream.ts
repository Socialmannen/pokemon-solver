import type { TrainingJob, TrainingUpdate } from './training-worker';

export function backgroundTraining(job: TrainingJob, source: Record<string, string>, signal: AbortSignal,
  onComplete?: (report: Extract<TrainingUpdate, { report: unknown }>['report']) => void,
  onCheckpoint?: (checkpoint: NonNullable<Extract<TrainingUpdate, { report: unknown }>['checkpoint']>) => void) {
  const encoder = new TextEncoder();
  const worker = new Worker(new URL('./training-worker.ts', import.meta.url).href);
  let stop = () => worker.terminate();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (value: object) => controller.enqueue(encoder.encode(JSON.stringify(value) + '\n'));
      const pulse = setInterval(() => write({ type: 'working' }), 4_000);
      const close = () => {
        stop();
        controller.close();
      };
      let stopped = false;
      stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(pulse);
        signal.removeEventListener('abort', close);
        worker.terminate();
      };
      if (signal.aborted) {
        close();
        return;
      }
      signal.addEventListener('abort', close, { once: true });
      write({ type: 'working' });
      worker.onmessage = ({ data }: MessageEvent<TrainingUpdate>) => {
        if (stopped) return;
        if (data.type === 'status') {
          write(data);
          return;
        }
        if (data.checkpoint) onCheckpoint?.(data.checkpoint);
        write({ type: data.type, report: { ...source, ...data.report } });
        if (data.type === 'done') {
          close();
          onComplete?.(data.report);
        }
      };
      worker.onerror = () => {
        if (stopped) return;
        write({ type: 'error', error: 'Bakgrundsanalysen kunde inte slutföras.' });
        close();
      };
      worker.postMessage(job);
    },
    cancel() { stop(); },
  });
  return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
}
