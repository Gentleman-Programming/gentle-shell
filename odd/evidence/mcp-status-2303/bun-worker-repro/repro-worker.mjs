import { parentPort, workerData } from 'node:worker_threads';

const { variant, wasm } = workerData;
if (variant === 'idle') {
	parentPort.on('message', () => {});
	parentPort.postMessage('started');
} else if (variant === 'js-loop') {
	parentPort.postMessage('started');
	for (;;) {}
} else if (variant === 'wasm-spin') {
	// (module (func (export "spin") (loop (br 0))))
	const { instance } = await WebAssembly.instantiate(new Uint8Array(wasm));
	parentPort.postMessage('started');
	instance.exports.spin();
} else {
	throw new Error('Unknown variant: ' + variant);
}
