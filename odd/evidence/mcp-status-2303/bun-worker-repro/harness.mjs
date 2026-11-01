import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dir = '/home/node/bun-repro';
mkdirSync(dir, { recursive: true });
writeFileSync(dir + '/repro.mjs', "import { Worker } from 'node:worker_threads';\nimport { writeFileSync } from 'node:fs';\n\n// Minimal reproducer: request worker termination without awaiting it, then unref.\nconst [variant, marker] = process.argv.slice(2);\nconst started = performance.now();\nconst elapsed = () => performance.now() - started;\nconst log = (record) => console.log(JSON.stringify({ ...record, elapsedMs: elapsed() }));\nprocess.on('exit', (code) => {\n\twriteFileSync(marker, JSON.stringify({ code, elapsedMs: elapsed() }) + '\\n');\n});\nconst wasm = [0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,7,8,1,4,115,112,105,110,0,0,10,9,1,7,0,3,64,12,0,11,11];\nconst worker = new Worker(new URL('./repro-worker.mjs', import.meta.url), { workerData: { variant, wasm } });\nworker.on('exit', (code) => log({ type: 'worker-exit', code }));\nworker.on('error', (error) => log({ type: 'worker-error', message: String(error?.message ?? error) }));\nworker.once('message', () => {\n\tlog({ type: 'started' });\n\tsetTimeout(() => {\n\t\tvoid worker.terminate().catch(() => undefined);\n\t\tworker.unref();\n\t\tlog({ type: 'termination-requested' });\n\t}, 100);\n});\n");
writeFileSync(dir + '/repro-worker.mjs', "import { parentPort, workerData } from 'node:worker_threads';\n\nconst { variant, wasm } = workerData;\nif (variant === 'idle') {\n\tparentPort.on('message', () => {});\n\tparentPort.postMessage('started');\n} else if (variant === 'js-loop') {\n\tparentPort.postMessage('started');\n\tfor (;;) {}\n} else if (variant === 'wasm-spin') {\n\t// (module (func (export \"spin\") (loop (br 0))))\n\tconst { instance } = await WebAssembly.instantiate(new Uint8Array(wasm));\n\tparentPort.postMessage('started');\n\tinstance.exports.spin();\n} else {\n\tthrow new Error('Unknown variant: ' + variant);\n}\n");
const clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
const optional = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
const sampleThreads = (pid) => {
	let tids;
	try { tids = readdirSync('/proc/' + pid + '/task'); } catch { return null; }
	return tids.map((tid) => {
		const stat = optional('/proc/' + pid + '/task/' + tid + '/stat');
		if (!stat) return null;
		const close = stat.lastIndexOf(')');
		const fields = stat.slice(close + 2).split(' ');
		return { tid: Number(tid), comm: stat.slice(stat.indexOf('(') + 1, close), state: fields[0], cpuMs: ((Number(fields[11]) + Number(fields[12])) * 1000) / clockTicks };
	}).filter(Boolean);
};
const sourceDigest = () => {
	const opts = { cwd: '/home/node/source', encoding: 'utf8', timeout: 5000 };
	execFileSync('git', ['diff-files', '--exit-code'], opts);
	return createHash('sha256').update(execFileSync('git', ['ls-files', '--stage', '-z'], opts)).digest('hex');
};
const before = sourceDigest();
const runs = [];
for (const variant of ['idle', 'js-loop', 'wasm-spin']) {
	for (const [runtime, command] of [['Node', process.execPath], ['Bun', 'bun']]) {
		const marker = dir + '/' + runtime + '-' + variant + '.exit-hook.json';
		rmSync(marker, { force: true });
		const started = performance.now();
		const events = [];
		const samples = [];
		let child;
		const outcome = await new Promise((resolve) => {
			child = execFile(command, [dir + '/repro.mjs', variant, marker], { cwd: dir, timeout: 20000 }, (error, stdout, stderr) =>
				resolve({ error: error ? { message: error.message, code: error.code ?? null, signal: error.signal ?? null, killed: error.killed ?? null } : null, stdout, stderr, exitCode: child.exitCode, signalCode: child.signalCode, elapsedMs: performance.now() - started }));
			child.stdout.on('data', (chunk) => events.push({ elapsedMs: performance.now() - started, stdout: String(chunk) }));
			const timer = setInterval(() => { const threads = sampleThreads(child.pid); if (threads) samples.push({ elapsedMs: performance.now() - started, threads }); }, 250);
			child.on('exit', (code, signal) => { clearInterval(timer); events.push({ elapsedMs: performance.now() - started, exit: { code, signal } }); });
		});
		const hook = optional(marker);
		runs.push({ runtime, variant, deadlineMs: 20000, killSignal: 'default SIGTERM', outcome, events, exitHook: hook ? JSON.parse(hook) : null, threadSamples: samples });
	}
}
const after = sourceDigest();
if (after !== before) throw new Error('Source index changed');
console.log(JSON.stringify({ purpose: 'standalone Bun worker termination reproducer; diagnostic only, not validation', versions: { node: process.version, bun: execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim() }, clockTicks, sourceIndexDigest: { before, after }, runs }, null, 2));
