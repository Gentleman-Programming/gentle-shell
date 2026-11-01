import { Worker } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';

// Minimal reproducer: request worker termination without awaiting it, then unref.
const [variant, marker] = process.argv.slice(2);
const started = performance.now();
const elapsed = () => performance.now() - started;
const log = (record) => console.log(JSON.stringify({ ...record, elapsedMs: elapsed() }));
process.on('exit', (code) => {
	writeFileSync(marker, JSON.stringify({ code, elapsedMs: elapsed() }) + '\n');
});
const wasm = [0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,7,8,1,4,115,112,105,110,0,0,10,9,1,7,0,3,64,12,0,11,11];
const worker = new Worker(new URL('./repro-worker.mjs', import.meta.url), { workerData: { variant, wasm } });
worker.on('exit', (code) => log({ type: 'worker-exit', code }));
worker.on('error', (error) => log({ type: 'worker-error', message: String(error?.message ?? error) }));
worker.once('message', () => {
	log({ type: 'started' });
	setTimeout(() => {
		void worker.terminate().catch(() => undefined);
		worker.unref();
		log({ type: 'termination-requested' });
	}, 100);
});
