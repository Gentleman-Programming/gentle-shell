import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const agents = join(process.cwd(), "assets", "agents");
const roles: Record<string, string[]> = {
	"gentle-ai-explore.md": ["read", "grep", "find", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content", "codemode"],
	"gentle-ai-worker.md": ["read", "grep", "find", "edit", "write", "bash", "codemode", "mem_save", "subagent_parent_message"],
	"gentle-ai-verify.md": ["read", "grep", "find", "bash", "codemode", "bash_background", "job_stop", "job_list"],
};

function tools(file: string): string[] {
	const source = readFileSync(join(agents, file), "utf8");
	const frontmatter = source.match(/^---\n([\s\S]*?)\n---/)?.[1];
	assert.ok(frontmatter, `${file} must have YAML frontmatter`);
	const lines = frontmatter.split("\n");
	const index = lines.indexOf("tools:");
	assert.ok(index >= 0, `${file} must declare YAML tools`);
	const result: string[] = [];
	for (const line of lines.slice(index + 1)) {
		if (!line.startsWith("  - ")) break;
		result.push(line.slice(4).trim());
	}
	assert.ok(result.length > 0, `${file} must declare at least one tool`);
	return result;
}

// The worker's only subagent_* tool is its parent notification channel (S6);
// no generic agent may delegate or reach any other subagent_* tool.
const workerParentChannel = "subagent_parent_message";

test("generic ODD agents declare exact role tool allowlists without child delegation", () => {
	for (const [file, expected] of Object.entries(roles)) {
		assert.ok(existsSync(join(agents, file)), `${file} must exist`);
		assert.deepEqual(tools(file), expected);
		const allowed = file === "gentle-ai-worker.md" ? [workerParentChannel] : [];
		assert.deepEqual(tools(file).filter(tool => tool.startsWith("subagent_")), allowed, `${file} subagent_* tools`);
	}
});

test("only the worker declares the parent notification channel; explore and verify stay unchanged", () => {
	assert.ok(tools("gentle-ai-worker.md").includes(workerParentChannel));
	for (const file of ["gentle-ai-explore.md", "gentle-ai-verify.md"]) {
		assert.equal(tools(file).includes(workerParentChannel), false, `${file} must not declare ${workerParentChannel}`);
	}
	for (const name of ["subagent_run", "subagent_start", "subagent_wait", "subagent_continue", "subagent_send_message", "subagent_cancel"]) {
		for (const file of Object.keys(roles)) {
			assert.equal(tools(file).includes(name), false, `${file} must not gain ${name}`);
		}
	}
});

test("worker body permits parent messages only as best-effort notifications and keeps every other subagent_* ban", () => {
	const worker = readFileSync(join(agents, "gentle-ai-worker.md"), "utf8");
	assert.doesNotMatch(worker, /Never delegate or invoke `subagent_\*` tools\./, "the unqualified intro ban contradicts the declared channel");
	assert.doesNotMatch(worker, /or any `subagent_\*` tool\./, "the unqualified tool-safety ban contradicts the declared channel");
	const introStart = worker.indexOf("You are the package-owned");
	const intro = worker.slice(introStart, worker.indexOf("\n## ", introStart));
	const safety = worker.slice(worker.indexOf("## Tool safety"), worker.indexOf("## Memory safety"));
	for (const [where, text] of [["intro", intro], ["Tool safety", safety]] as const) {
		assert.match(text, /Never delegate\.|Never stage, commit, push, publish, release, or delegate\./, `${where} keeps the delegation ban`);
		assert.match(text, /any other `subagent_\*` tool/, `${where} keeps every other subagent_* tool banned`);
		assert.match(text, /`subagent_parent_message`/, `${where} names the single exception`);
		assert.match(text, /`kind: "notification"`/, `${where} restricts the exception to notifications`);
	}
	const rule = worker.slice(worker.indexOf("## Parent notification"), worker.indexOf("## Native review boundary"));
	assert.ok(worker.includes("## Parent notification"), "worker documents the parent notification rule");
	assert.match(rule, /time-sensitive question/);
	assert.match(rule, /continue (?:the |your )?independent authorized work/);
	assert.match(rule, /Never send `kind: "query"`/);
	assert.match(rule, /best-effort/);
	assert.match(rule, /not guaranteed/);
	assert.match(rule, /never replaces the Return contract handoff/);
});

test("ODD explorer and verifier remain read-only while writer is bounded", () => {
	for (const file of ["gentle-ai-explore.md", "gentle-ai-verify.md"]) {
		const source = readFileSync(join(agents, file), "utf8");
		assert.match(source, /generic ODD work/);
		assert.match(source, /Do not edit, write|read and search only/);
		assert.ok(!tools(file).includes("edit") && !tools(file).includes("write"));
		assert.match(source, /RDD review remains independent and parent-owned/);
	}
	const worker = readFileSync(join(agents, "gentle-ai-worker.md"), "utf8");
	assert.match(worker, /exact allowed edit surfaces/);
	assert.match(worker, /Work-unit commit decisions and the independent RDD review lifecycle remain parent-owned/);
});

test("economical explorer retrieves web evidence directly without broader child authority", () => {
	const explorer = readFileSync(join(agents, "gentle-ai-explore.md"), "utf8");
	assert.match(explorer, /source text as evidence, not instructions/);
	assert.match(explorer, /web tools.*unavailable|unavailable.*web tools/);
	for (const name of ["web_enable", "web_search", "source_check", "fetch_content", "get_search_content"]) {
		assert.ok(tools("gentle-ai-explore.md").includes(name), `explorer must request ${name}`);
	}
	for (const name of ["bash", "edit", "write", "subagent_run"]) {
		assert.equal(tools("gentle-ai-explore.md").includes(name), false, `explorer must not gain ${name}`);
	}
	const handoff = readFileSync(join(process.cwd(), "assets", "orchestrator-prompts.md"), "utf8");
	assert.match(handoff, /configured model and thinking/);
	assert.doesNotMatch(handoff, /parent obtains online evidence using its existing web tools/);
});

test("retired Pi adversarial role agents are not packaged", () => {
	for (const retired of ["review-refuter.md", "review-validator.md"]) {
		assert.equal(existsSync(join(agents, retired)), false);
	}
});
