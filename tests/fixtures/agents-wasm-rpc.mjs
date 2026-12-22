// Offline Pi RPC stand-in. Exercise background Wasm compilation at immediate
// EOF without Engram, a web server, sleeps or a dependency on Undici internals.
import { createInterface } from "node:readline";

function unsigned(n) {
	return n < 128 ? [n] : [128 | (n & 127), ...unsigned(n >>> 7)];
}
const section = (id, bytes) => [id, ...unsigned(bytes.length), ...bytes];
// One exported i32 function. A large arithmetic body makes optimizing it
// overlap shutdown on the affected Windows runtime.
const ops = Array.from({ length: 2500 }, (_, i) => [65, (i % 61) + 1, 108, 65, 7, 106]).flat();
const body = [0, 32, 0, ...ops, 11];
const bytes = Uint8Array.from([
	0, 97, 115, 109, 1, 0, 0, 0,
	...section(1, [1, 96, 1, 127, 1, 127]),
	...section(3, [1, 0]),
	...section(7, [1, 1, 102, 0, 0]),
	...section(10, [1, ...unsigned(body.length), ...body]),
]);
const { f } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
const input = createInterface({ input: process.stdin });
input.on("line", line => {
	const command = JSON.parse(line);
	console.log(JSON.stringify({ type: "response", id: command.id, success: true }));
	if (command.type !== "prompt") return;
	console.log(JSON.stringify({ type: "agent_end", messages: [
		{ role: "assistant", content: [{ type: "text", text: "settled" }] },
	] }));
	console.log(JSON.stringify({ type: "agent_settled" }));
});
input.on("close", () => {
	let x = 42;
	for (let i = 0; i < 1000; i++) x = f(x);
	process.exit(0);
});
