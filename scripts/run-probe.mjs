#!/usr/bin/env node
// Bounded probe runner for the independent verifier (S18).
// usage: node run-probe.mjs [--window <seconds>=300] [--budget <seconds>=1800] [--restarts <n>=1]
//        [--scratch <dir> [--env NAME=value]...] -- <command>
//
// Runs <command> through a shell in its own process tree, streaming stdout/stderr through unchanged, with one
// `[probe-runner] ...` progress line on stderr per window. At each window end the tree is alive when it wrote
// new output or used CPU since the previous window; alive keeps running while the total budget lasts, stuck is
// killed and restarted from scratch at most --restarts times, and a further stall or the budget stops it.
// Exit: the command's exit code when it finished, 124 when stopped. The last stdout line is a JSON receipt.
//
// Clean environment (S23): with --scratch (an existing absolute directory) every attempt starts with only PATH,
// HOME=<scratch>/home and TMPDIR=<scratch>/tmp (both created; on Windows also TMP/TEMP, USERPROFILE,
// APPDATA=<home>/AppData/Roaming and LOCALAPPDATA=<home>/AppData/Local, also created),
// NODE_COMPILE_CACHE=<scratch>/node-compile-cache, NO_UPDATE_NOTIFIER=1, on Windows the parent's system roots
// (WINDOWS_ROOTS), the toolchain locations (TOOLCHAIN_LOCATIONS, S24), and each --env pair; the receipt says
// cleanEnv true. Without --scratch the probe inherits this runner's environment.
//
// Shell: POSIX uses /bin/bash (else bash on PATH, else /bin/sh) with -c. Windows uses Git Bash (Git for Windows
// install, else bash.exe on PATH except the System32 WSL launcher), the shell of the verifier's bash tool, and
// falls back to `cmd.exe /d /s /c`.
// Tree: POSIX runs the shell as a new process group (detached), killed with SIGTERM then SIGKILL after 5s; a
// detached guard kills that group if this runner dies without cleaning up (an aborted bash tool SIGKILLs the
// runner's group, which no longer contains the probe). Windows kills with `taskkill /T /F`.
// CPU: Linux reads /proc (utime+stime+cutime+cstime of the group's processes; `ps` time has 1s resolution),
// other POSIX `ps -o pid=,time= -g <pgid>`, Windows Win32_Process times of the tree walked by ParentProcessId.
// When a CPU read fails the receipt says cpuSignal "unavailable" and liveness uses output only.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { constants } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const USAGE = "usage: run-probe.mjs [--window <seconds>=300] [--budget <seconds>=1800] [--restarts <n>=1] [--scratch <dir> [--env NAME=value]...] -- <command>";
// System roots, no secrets (S10 #3304): cmd, PATHEXT lookup and CLI plugins under %ProgramFiles% need them.
const WINDOWS_ROOTS = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramData"];
// Toolchains, version managers and package caches that default to a directory under the home (S24): with HOME in
// the scratch they would find nothing (rustup: "no active toolchain"). Each is forwarded with this runner's value,
// else its default directory under the real home when that exists; names without a default only when set.
const TOOLCHAIN_LOCATIONS = { RUSTUP_HOME: ".rustup", CARGO_HOME: ".cargo", GOPATH: "go", GOMODCACHE: "", GOROOT: "", JAVA_HOME: "", GRADLE_USER_HOME: ".gradle", DENO_DIR: "", PUB_CACHE: ".pub-cache", GEM_HOME: "", GEM_PATH: "", RBENV_ROOT: ".rbenv", PYENV_ROOT: ".pyenv", VOLTA_HOME: ".volta", ASDF_DATA_DIR: ".asdf", MISE_DATA_DIR: ".local/share/mise" };
const STOPPED_EXIT = 124, KILL_GRACE_MS = 5000;
// Less CPU than this in a whole window is shell startup or `ps` rounding, not progress.
const CPU_PROGRESS_SECONDS = 0.05;
const win32 = process.platform === "win32";
const started = performance.now();
const elapsed = () => performance.now() - started;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = line => process.stderr.write(`[probe-runner] ${line}\n`);

// The options, undefined for a usage error, or { error } for an invalid --scratch or --env.
function parseArgs(argv) {
	const split = argv.indexOf("--"), options = { window: 300, budget: 1800, restarts: 1 }, env = [];
	let scratch;
	if (split < 0) return;
	const flags = argv.slice(0, split);
	for (let i = 0; i < flags.length; i += 2) {
		const key = flags[i].replace(/^--/, ""), raw = flags[i + 1];
		if (raw !== undefined && flags[i] === "--scratch") { scratch = raw; continue; }
		if (raw !== undefined && flags[i] === "--env") { env.push(raw); continue; }
		if (!flags[i].startsWith("--") || !(key in options) || !/^\d+(\.\d+)?$/.test(raw ?? "")) return;
		const value = Number(raw);
		if (key === "restarts" ? !Number.isInteger(value) : value <= 0) return;
		options[key] = value;
	}
	const command = argv.slice(split + 1).join(" ");
	if (!command.trim()) return;
	if (scratch === undefined) return env.length ? { error: "--env requires --scratch" } : { ...options, command };
	let directory = false;
	try { directory = isAbsolute(scratch) && statSync(scratch).isDirectory(); } catch {}
	if (!directory) return { error: `--scratch must be an existing absolute directory: ${scratch}` };
	const pairs = [];
	for (const pair of env) {
		const equals = pair.indexOf("=");
		if (equals < 0 || !/^[A-Za-z_][A-Za-z0-9_()]*$/.test(pair.slice(0, equals))) return { error: `invalid --env "${pair}": expected NAME=value with NAME matching ^[A-Za-z_][A-Za-z0-9_()]*$` };
		pairs.push([pair.slice(0, equals), pair.slice(equals + 1)]);
	}
	return { ...options, command, scratch, env: pairs };
}

// The clean probe environment (S23), built from this runner's own values, never the model's.
function cleanEnv(scratch, pairs) {
	const home = join(scratch, "home"), tmp = join(scratch, "tmp");
	for (const dir of [home, tmp]) mkdirSync(dir, { recursive: true });
	const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, NODE_COMPILE_CACHE: join(scratch, "node-compile-cache"), NO_UPDATE_NOTIFIER: "1" };
	if (win32) {
		const appData = join(home, "AppData", "Roaming"), localAppData = join(home, "AppData", "Local");
		for (const dir of [appData, localAppData]) mkdirSync(dir, { recursive: true });
		Object.assign(env, { TMP: tmp, TEMP: tmp, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData });
		for (const name of WINDOWS_ROOTS) if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	// The runner's own home; without one, only locations the runner has set are forwarded.
	const realHome = process.env[win32 ? "USERPROFILE" : "HOME"];
	for (const [name, dir] of Object.entries(TOOLCHAIN_LOCATIONS)) {
		const fallback = dir && realHome ? join(realHome, dir) : undefined;
		if (process.env[name] !== undefined) env[name] = process.env[name];
		else if (fallback && existsSync(fallback)) env[name] = fallback;
	}
	for (const [name, value] of pairs) env[name] = value;
	return env;
}

function onPath(name) {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		// System32\bash.exe is the WSL launcher, not a shell for this workspace.
		if (!dir || (win32 && /[\\/]system32[\\/]?$/i.test(dir))) continue;
		if (existsSync(join(dir, name))) return join(dir, name);
	}
}

function shellFor(command) {
	if (!win32) return { file: existsSync("/bin/bash") ? "/bin/bash" : onPath("bash") ?? "/bin/sh", args: ["-c", command] };
	const bash = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)
		.map(dir => join(dir, "Git", "bin", "bash.exe")).find(path => existsSync(path)) ?? onPath("bash.exe");
	if (bash) return { file: bash, args: ["-c", command] };
	return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
}

// [[dd-]hh:]mm:ss[.ff] as printed by ps.
function cpuSeconds(text) {
	const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
	return match ? ((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 60 + Number(match[3])) * 60 + Number(match[4]) : NaN;
}

const run = (file, args) => new Promise(resolve => execFile(file, args, { encoding: "utf8", timeout: 15_000, windowsHide: true },
	(error, stdout) => resolve(error ? undefined : stdout)));

// CPU seconds per live process of the probe tree, or undefined when it cannot be read.
async function sampleCpu(pid) {
	const times = new Map();
	if (process.platform === "linux" && existsSync("/proc/self/stat")) {
		for (const name of readdirSync("/proc")) {
			if (!/^\d+$/.test(name)) continue;
			let stat;
			try { stat = readFileSync(`/proc/${name}/stat`, "utf8"); } catch { continue; }
			// Fields after "(comm) ": state ppid pgrp ... utime(11) stime cutime cstime, in USER_HZ (100) ticks.
			const field = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (Number(field[2]) === pid) times.set(name, (Number(field[11]) + Number(field[12]) + Number(field[13]) + Number(field[14])) / 100);
		}
		return times;
	}
	if (!win32) {
		const out = await run("ps", ["-o", "pid=,time=", "-g", String(pid)]);
		for (const line of out?.split("\n") ?? []) {
			const [id, time] = line.trim().split(/\s+/);
			if (id) times.set(id, cpuSeconds(time ?? ""));
		}
	} else {
		const script = `$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime);` +
			`$tree=@(${pid});$i=0;while($i -lt $tree.Count){foreach($p in $all){if($p.ParentProcessId -eq $tree[$i] -and $tree -notcontains $p.ProcessId){$tree+=$p.ProcessId}};$i++};` +
			`foreach($p in $all){if($tree -contains $p.ProcessId){"$($p.ProcessId) $([uint64]$p.KernelModeTime+[uint64]$p.UserModeTime)"}}`;
		const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
		for (const line of out?.split(/\r?\n/) ?? []) {
			const [id, ticks] = line.trim().split(/\s+/);
			if (id) times.set(id, Number(ticks) / 1e7);
		}
	}
	return times.size && [...times.values()].every(Number.isFinite) ? times : undefined;
}

// CPU used since the previous sample; a process absent before counts in full.
const cpuProgress = (before, now) => [...now].reduce((sum, [id, seconds]) => sum + Math.max(0, seconds - (before.get(id) ?? 0)), 0);

// Kills the guarded tree's group when this runner dies before saying "done" (stdin EOF without it).
const GUARD = `let done=false;process.stdin.on("data",d=>{if(String(d).includes("done"))done=true}).on("close",()=>{if(!done)try{process.kill(-Number(process.argv[1]),"SIGKILL")}catch{}process.exit(0)}).resume()`;

async function killTree(attempt) {
	const { pid } = attempt.child;
	if (!pid) return;
	if (win32) {
		const taskkill = process.env.SystemRoot ? join(process.env.SystemRoot, "System32", "taskkill.exe") : "taskkill";
		await run(taskkill, ["/T", "/F", "/PID", String(pid)]);
		await Promise.race([attempt.exited, pause(KILL_GRACE_MS)]);
		return;
	}
	const signal = name => { try { process.kill(-pid, name); return true; } catch { return false; } };
	const drained = async ms => { const deadline = Date.now() + ms; while (signal(0) && Date.now() < deadline) await pause(50); return !signal(0); };
	if (signal("SIGTERM") && !(await drained(KILL_GRACE_MS))) { signal("SIGKILL"); await drained(2000); }
}

// The shell is resolved from this runner's environment before the probe gets its own (env undefined inherits it).
function launch(command, env) {
	const shell = shellFor(command);
	const child = spawn(shell.file, shell.args, { detached: !win32, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: shell.verbatim });
	const attempt = { child, bytes: 0, exitCode: undefined };
	child.stdout.on("data", chunk => { attempt.bytes += chunk.length; state.lastStdoutByte = chunk.at(-1); process.stdout.write(chunk); });
	child.stderr.on("data", chunk => { attempt.bytes += chunk.length; process.stderr.write(chunk); });
	attempt.exited = new Promise(resolve => {
		child.once("error", error => { log(`cannot start ${shell.file}: ${error.message}`); resolve(127); });
		child.once("exit", (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
	}).then(code => (attempt.exitCode = code));
	attempt.closed = new Promise(resolve => child.once("close", resolve));
	if (!win32 && child.pid) {
		attempt.guard = spawn(process.execPath, ["-e", GUARD, String(child.pid)], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
		attempt.guard.on("error", () => {});
		attempt.guard.stdin.on("error", () => {});
		attempt.guard.unref();
	}
	return attempt;
}

// Kills whatever is left of the tree, forwards the remaining output and releases the guard.
async function finish(attempt) {
	await killTree(attempt);
	await Promise.race([attempt.closed, pause(2000)]);
	attempt.child.stdout.destroy();
	attempt.child.stderr.destroy();
	attempt.guard?.stdin.end("done\n");
}

const state = { attempt: undefined, lastStdoutByte: undefined, signalled: false };

async function main(options) {
	const windowMs = options.window * 1000, budgetMs = options.budget * 1000;
	const receipt = { probeRunner: 1, command: options.command, exit: STOPPED_EXIT, finished: false, attempts: 0, restarts: 0, windows: 0, stoppedBy: null, cpuSignal: "ok", elapsedMs: 0 };
	if (options.scratch) receipt.cleanEnv = true;
	const env = options.scratch ? cleanEnv(options.scratch, options.env) : undefined;
	for (;;) {
		const attempt = state.attempt = launch(options.command, env);
		receipt.attempts++;
		let seenBytes = 0, cpuBefore = new Map(), verdict;
		while (!verdict) {
			let timer;
			await Promise.race([attempt.exited, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, Math.min(windowMs, budgetMs - elapsed()))); })]);
			clearTimeout(timer);
			if (attempt.exitCode !== undefined) { verdict = "finished"; break; }
			receipt.windows++;
			const output = attempt.bytes - seenBytes;
			seenBytes = attempt.bytes;
			const head = `window ${receipt.windows} (attempt ${receipt.attempts}, ${(elapsed() / 1000).toFixed(1)}s of ${options.budget}s)`;
			if (elapsed() >= budgetMs) { log(`${head}: total budget reached; killing the probe tree and stopping`); verdict = "budget"; break; }
			const cpuNow = receipt.cpuSignal === "ok" ? await sampleCpu(attempt.child.pid) : undefined;
			if (attempt.exitCode !== undefined) { verdict = "finished"; break; }
			if (!cpuNow) receipt.cpuSignal = "unavailable";
			const cpu = cpuNow ? cpuProgress(cpuBefore, cpuNow) : 0;
			if (cpuNow) cpuBefore = cpuNow;
			const evidence = `output +${output} bytes, cpu ${cpuNow ? `+${cpu.toFixed(2)}s` : "unavailable"}`;
			if (output > 0 || cpu >= CPU_PROGRESS_SECONDS) { log(`${head}: alive (${evidence}); continuing`); continue; }
			const restart = receipt.restarts < options.restarts;
			log(`${head}: stuck (${evidence}); killing the probe tree and ${restart ? `restarting (${receipt.restarts + 1} of ${options.restarts})` : "stopping"}`);
			verdict = restart ? "restart" : "stuck";
		}
		await finish(attempt);
		if (state.signalled) return new Promise(() => {});
		if (verdict === "finished") Object.assign(receipt, { exit: attempt.exitCode, finished: true });
		else if (verdict === "restart" && elapsed() < budgetMs) { receipt.restarts++; continue; }
		else receipt.stoppedBy = verdict === "restart" ? "budget" : verdict;
		receipt.elapsedMs = Math.round(elapsed());
		const separator = state.lastStdoutByte === undefined || state.lastStdoutByte === 10 ? "" : "\n";
		process.stdout.write(`${separator}${JSON.stringify(receipt)}\n`, () => process.exit(receipt.exit));
		return;
	}
}

const options = parseArgs(process.argv.slice(2));
if (!options || options.error) {
	process.stderr.write(`${options ? `run-probe.mjs: ${options.error}\n` : ""}${USAGE}\n`);
	process.exit(2);
}
for (const name of ["SIGINT", "SIGTERM"]) {
	process.on(name, async () => {
		if (state.signalled) return;
		state.signalled = true;
		log(`received ${name}; killing the probe tree`);
		if (state.attempt) await finish(state.attempt);
		process.exit(128 + constants.signals[name]);
	});
}
main(options);
