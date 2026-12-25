import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createCandidateOwner, prepareCandidateOwnerParent, WindowsDaclValidationError, WindowsOwnerValidationError } from "../lib/review-candidate-view-owner.ts";

function fixture(t: test.TestContext) {
	fs.mkdirSync(resolve("tmp"), { recursive: true });
	const base = fs.realpathSync(fs.mkdtempSync(join(resolve("tmp"), "owner-identity-")));
	const commonDir = join(base, "common");
	const parent = join(commonDir, "gentle-ai", "candidate-views");
	fs.mkdirSync(parent, { recursive: true });
	const boundary = [commonDir, dirname(parent), parent];
	let user = "S-1-5-21-1-2-3-1001";
	let identityFailure = "";
	let replacedMarker = false;
	let whoamiUser: string | undefined;
	let foreignPath: string | undefined;
	// When set, a boundary directory reads back a non-private (unprotected) DACL until it is enforced.
	let nonPrivateUntilEnforced = false;
	// When set, the ACL setter fails with this errno code (#3580 ETIMEDOUT fixture).
	let setterFailureCode = "";
	// When set, this boundary directory reads back a structurally malformed DACL.
	let malformedDaclPath: string | undefined;
	let malformedDaclValue = "D:P(A;OICI;FA;;;SY";
	let daclOverridePath: string | undefined;
	let daclOverrideValue: string | ((enforced: boolean) => string) | undefined;
	const probes = { user: 0, whoami: 0, administrator: 0, owner: [] as string[], dacl: [] as string[], enforce: [] as string[], sddl: [] as string[] };
	const native = fs.realpathSync.native;
	t.mock.method(fs.realpathSync, "native", (path: string) =>
		path.startsWith("\\\\?\\GLOBALROOT\\SystemRoot\\System32") ? path : native(path));
	t.mock.method(childProcess, "execFileSync", (command: string, args: string[], options: any) => {
		const name = command.split(/[\\/]/).at(-1);
		if (name === "whoami.exe") {
			probes.user++;
			probes.whoami++;
			return identityFailure === "user" ? "unavailable" : whoamiUser ?? user;
		}
		if (name === "powershell.exe") {
			const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
			if (script.includes("gentle-pi.windows-acl-probe/v1")) {
				probes.user++;
				if (identityFailure === "user") throw Object.assign(new Error("fixture user unavailable"), { code: "EACCES" });
				probes.administrator++;
				if (identityFailure === "administrator") throw Object.assign(new Error("fixture administrator unavailable"), { code: "EACCES" });
				const requests = JSON.parse(options.input) as { path: string; kind: string }[];
				return JSON.stringify({ schema: "gentle-pi.windows-acl-probe/v1", user, localAdministrator: "S-1-5-21-1-2-3-500", entries: requests.map((request, index) => {
					probes.owner.push(request.path); probes.dacl.push(request.path);
					const directory = request.kind === "directory";
					const flags = directory ? "OICI" : "ID";
					const protection = directory && !(nonPrivateUntilEnforced && !probes.enforce.includes(request.path)) ? "P" : "";
					return { index, owner: (replacedMarker && request.path.endsWith(".owner.json")) || request.path === foreignPath ? "S-1-5-21-9-8-7-1002" : user,
						// Unparseable as an SDDL DACL (unclosed first ACE): structural, unlike a
						// well-formed DACL failing validation (e.g. ace-shape), which is repaired.
						dacl: request.path === malformedDaclPath ? malformedDaclValue : request.path === daclOverridePath && daclOverrideValue !== undefined ? (typeof daclOverrideValue === "function" ? daclOverrideValue(probes.enforce.includes(request.path)) : daclOverrideValue) : `D:${protection}(A;${flags};FA;;;${user})(A;${flags};FA;;;SY)(A;${flags};FA;;;BA)` };
				}) });
			}
			if (script.includes("SetAccessControl")) {
				probes.enforce.push(options.env.GENTLE_PI_CANDIDATE_ACL_PATH);
				probes.sddl.push(options.env.GENTLE_PI_CANDIDATE_ACL_SDDL);
				if (setterFailureCode !== "") throw Object.assign(new Error(`fixture setter ${setterFailureCode}`), { code: setterFailureCode });
				return "";
			}
			const path = options.env.GENTLE_PI_CANDIDATE_OWNER_PATH;
			probes.owner.push(path);
			return (replacedMarker && path.endsWith(".owner.json")) || path === foreignPath ? "S-1-5-21-9-8-7-1002" : user;
		}
		throw new Error(`Unexpected subprocess: ${name}`);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(base, { recursive: true, force: true });
	});
	return { commonDir, parent, boundary, probes,
		changeUser: () => { user = "S-1-5-21-4-5-6-1002"; },
		failIdentity: (kind: string) => { identityFailure = kind; },
		disagreeWhoami: () => { whoamiUser = "S-1-5-21-7-7-7-1003"; },
		foreignOwner: (path: string) => { foreignPath = path; },
		nonPrivateBoundary: () => { nonPrivateUntilEnforced = true; },
		failSetter: (code = "ETIMEDOUT") => { setterFailureCode = code; },
		malformedDacl: (path: string, dacl = "D:P(A;OICI;FA;;;SY") => { malformedDaclPath = path; malformedDaclValue = dacl; },
		overrideDacl: (path: string, value: string | ((enforced: boolean) => string)) => { daclOverridePath = path; daclOverrideValue = value; },
		replaceMarker: () => { replacedMarker = true; } };
}

test("Windows creation refreshes identity at each boundary and preserves every filesystem probe", (t) => {
	const f = fixture(t);
	for (let operation = 1; operation <= 2; operation++) {
		if (operation === 2) f.changeUser();
		const root = join(f.parent, randomUUID());
		const owner = createCandidateOwner(f.commonDir, root, "win32");
		const marker = `${root}.owner.json`;
		assert.equal(owner.root, root);
		assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), owner);
		assert.equal(fs.existsSync(root), false);
		assert.equal(f.probes.user, operation * 2, "fresh user SID at the parent batch and marker boundary");
		assert.equal(f.probes.administrator, operation * 2, "fresh administrator SID at the parent batch and marker boundary");
		assert.deepEqual(f.probes.owner.slice((operation - 1) * 4), [...f.boundary, marker]);
		assert.deepEqual(f.probes.dacl.slice((operation - 1) * 4), [...f.boundary, marker]);
		assert.deepEqual(f.probes.enforce, []);
	}
});

test("Windows preparation retains fresh pre-write and post-write owner/DACL checks", (t) => {
	const f = fixture(t);
	f.nonPrivateBoundary();
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.equal(f.probes.user, 4, "one pre-write identity batch plus one fresh read-back per directory");
	assert.equal(f.probes.whoami, 0);
	assert.equal(f.probes.administrator, 4);
	assert.deepEqual(f.probes.owner, [...f.boundary, ...f.boundary.flatMap(path => [path, path])]);
	// The pre-write batch observes the DACLs it is about to replace; only the
	// read-back observations are validated as private.
	assert.deepEqual(f.probes.dacl, [...f.boundary, ...f.boundary]);
	assert.deepEqual(f.probes.enforce, f.boundary);
});

test("Windows preparation takes its identity from the probe that reads owners back", (t) => {
	const f = fixture(t);
	// whoami and the .NET token can only disagree in theory; preparation must
	// not depend on a second identity source it never re-reads.
	f.disagreeWhoami();
	f.nonPrivateBoundary();
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.equal(f.probes.whoami, 0);
	assert.deepEqual(f.probes.enforce, f.boundary);
	for (const sddl of f.probes.sddl) assert.match(sddl, /^D:P\(A;OICI;FA;;;S-1-5-21-1-2-3-1001\)/);
});

// #3676: rewriting an inheritable DACL re-propagates it through the whole Git common directory;
// a boundary the pre-write probe already reads back as exactly private is kept as is.
test("Windows preparation keeps an already-private boundary without rewriting any DACL", (t) => {
	const f = fixture(t);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.equal(f.probes.user, 1, "one identity batch, no read-back after a rewrite");
	assert.equal(f.probes.whoami, 0);
	assert.equal(f.probes.administrator, 1);
	assert.deepEqual(f.probes.owner, f.boundary);
	assert.deepEqual(f.probes.dacl, f.boundary);
	assert.deepEqual(f.probes.enforce, []);
});

// #3580 (2026-11-26): a setter timeout must not fail preparation when the fresh probe already
// reported trusted owners and exact protected DACLs for every boundary directory.
test("Windows preparation succeeds without invoking a timing-out setter when every DACL is already valid", (t) => {
	const f = fixture(t);
	f.failSetter("ETIMEDOUT");
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [], "setter never runs for already-valid DACLs");
	assert.equal(f.probes.user, 1, "one fresh identity batch and no post-write read-back");
});

// #3580 preserve case: a structurally malformed DACL observation fails before any write, even
// when an earlier boundary genuinely needs repair (setter untouched for every boundary).
test("Windows preparation rejects a malformed DACL observation before rewriting any DACL", (t) => {
	const f = fixture(t);
	f.nonPrivateBoundary();
	f.malformedDacl(f.boundary[1]!);
	assert.throws(() => prepareCandidateOwnerParent(f.commonDir, "win32"), WindowsDaclValidationError);
	assert.deepEqual(f.probes.enforce, [], "no boundary is rewritten when a fresh observation is malformed");
});

const EXACT_ACES = "(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

// A well-formed conditional ACE carries one parenthesized condition inside its ACE group; the
// structural gate must admit it so validation (not the pre-write gate) classifies it repairable.
test("Windows preparation repairs a conditional-ACE DACL instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : "D:P(XA;OICI;FA;;;WD;(@User.Project == 1))");
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "conditional ACE reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

// D:PAI is the protected form Windows emits (P + auto-inherited); with exact ACEs it is already
// valid, so the setter must not run.
test("Windows preparation keeps an exact D:PAI boundary without rewriting any DACL", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, `D:PAI${EXACT_ACES}`);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [], "setter never runs for an exact D:PAI DACL");
	assert.equal(f.probes.user, 1, "one identity batch, no read-back after a rewrite");
});

// SDDL emits control flags in the canonical order P, AR, AI. An exact D:PARAI boundary is
// already private and must be kept without a setter; an unprotected D:ARAI boundary repairs.
test("Windows preparation keeps an exact D:PARAI boundary without rewriting any DACL", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, `D:PARAI${EXACT_ACES}`);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [], "setter never runs for an exact D:PARAI DACL");
	assert.equal(f.probes.user, 1, "one identity batch, no read-back after a rewrite");
});

test("Windows preparation repairs an exact-ACE D:ARAI boundary instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : `D:ARAI${EXACT_ACES}`);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "unprotected D:ARAI reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

// D:AI carries exact ACEs but no protection (P): it is well-formed, so the gate admits it, and
// validation classifies it repairable (protection) rather than rejecting it before any write.
test("Windows preparation repairs an exact-ACE D:AI boundary instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : `D:AI${EXACT_ACES}`);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "unprotected D:AI reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

// Conditional expressions can nest more than one level; the structural gate must admit balanced
// groups of any depth so validation still classifies the ACE as repairable.
test("Windows preparation repairs a deeply nested conditional-ACE DACL instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : `D:P(XA;OICI;FA;;;WD;(@User.Title=="PM" && (@User.Division=="Finance" || @User.Project == 1)))`);
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "nested conditional ACE reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

test("Windows preparation rejects an unbalanced nested conditional ACE before rewriting any DACL", (t) => {
	const f = fixture(t);
	f.nonPrivateBoundary();
	f.malformedDacl(f.boundary[1]!, "D:P(XA;OICI;FA;;;WD;(@User.Project == 1)");
	assert.throws(() => prepareCandidateOwnerParent(f.commonDir, "win32"), WindowsDaclValidationError);
	assert.deepEqual(f.probes.enforce, [], "no boundary is rewritten when a nested ACE group is unbalanced");
});

// A closed five-field ACE is well-formed SDDL that fails validation (ace-shape); unlike the
// unclosed malformed observation above it must be repaired, not rejected pre-write.
test("Windows preparation repairs a closed five-field ACE instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : "D:P(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;FA;;SY)(A;OICI;FA;;;BA)");
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "closed five-field ACE reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

// Preserve pin for the ace-shape precedence pre-pass in validatePrivateWindowsDacl: the thread's
// unprotected five-field example now reports ace-shape there, but preparation classification is
// unchanged — a balanced, canonical-flag DACL still reaches the setter and post-write validation.
test("Windows preparation repairs the unprotected five-field ACE example instead of rejecting it before any write", (t) => {
	const f = fixture(t);
	f.overrideDacl(f.boundary[1]!, (enforced) => enforced ? `D:P${EXACT_ACES}` : "D:(A;OICI;FA;;SY)");
	assert.equal(prepareCandidateOwnerParent(f.commonDir, "win32"), f.parent);
	assert.deepEqual(f.probes.enforce, [f.boundary[1]!], "unprotected five-field ACE reaches the setter");
	assert.deepEqual(f.probes.dacl, [...f.boundary, f.boundary[1]!], "post-write validation re-reads the repaired boundary");
});

for (const index of [0, 1, 2]) test(`Windows preparation rejects a foreign owner at boundary ${index} before rewriting any DACL`, (t) => {
	const f = fixture(t);
	f.foreignOwner(f.boundary[index]!);
	assert.throws(() => prepareCandidateOwnerParent(f.commonDir, "win32"), WindowsOwnerValidationError);
	assert.deepEqual(f.probes.enforce, []);
});

for (const kind of ["user", "administrator"]) test(`Windows preparation fails closed on ${kind} identity failure before rewriting any DACL`, (t) => {
	const f = fixture(t);
	f.failIdentity(kind);
	assert.throws(() => prepareCandidateOwnerParent(f.commonDir, "win32"), WindowsOwnerValidationError);
	assert.deepEqual(f.probes.enforce, []);
});

for (const kind of ["user", "administrator"]) test(`Windows creation fails closed on fresh ${kind} identity failure`, (t) => {
	const f = fixture(t);
	const first = createCandidateOwner(f.commonDir, join(f.parent, randomUUID()), "win32");
	const marker = `${first.root}.owner.json`;
	const before = fs.readFileSync(marker, "utf8");
	const stored = fs.readdirSync(f.parent);
	f.failIdentity(kind);
	const root = join(f.parent, randomUUID());
	assert.throws(() => createCandidateOwner(f.commonDir, root, "win32"), WindowsOwnerValidationError);
	assert.equal(fs.existsSync(root), false);
	assert.equal(fs.existsSync(`${root}.owner.json`), false);
	assert.equal(fs.readFileSync(marker, "utf8"), before);
	assert.deepEqual(fs.readdirSync(f.parent), stored);
	assert.equal(f.probes.owner.length, 4);
	assert.equal(f.probes.dacl.length, 4);
});

test("Windows creation rollback rechecks a replaced marker owner before removal", (t) => {
	const f = fixture(t);
	const write = fs.writeFileSync;
	const root = join(f.parent, randomUUID());
	const marker = `${root}.owner.json`;
	t.mock.method(fs, "writeFileSync", (...args: any[]) => {
		if (typeof args[0] === "number") {
			f.replaceMarker();
			throw new Error("fixture write failure");
		}
		return (write as any)(...args);
	});
	syncBuiltinESMExports();
	assert.throws(() => createCandidateOwner(f.commonDir, root, "win32"), /fixture write failure/);
	assert.equal(f.probes.user, 3, "rollback obtains another fresh identity observation");
	assert.equal(f.probes.administrator, 3);
	assert.deepEqual(f.probes.owner, [...f.boundary, marker, marker]);
	assert.deepEqual(f.probes.dacl, [...f.boundary, marker, marker]);
	assert.equal(fs.existsSync(marker), true, "unproven marker survives rollback");
	assert.equal(fs.readFileSync(marker, "utf8"), "");
	assert.equal(fs.existsSync(root), false);
});
