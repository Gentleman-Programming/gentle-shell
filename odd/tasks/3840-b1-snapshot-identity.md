# B1 — Private snapshot identity (Profiles Track B)

Spec: #3840 (contract), index #2716 revision v4. Base: A2 record (#2742, merged).
A session routes on an edited copy without writing `profiles.json`; the name is provenance, the copy is the authority.
Worktree: gentle-shell-1064-final. Branch: feat/3840-b1-snapshot-identity (to create off origin/main).

## Specs

- S1 (R-SNAP, #2716 verbatim): "A session can use an edited snapshot without pretending it is a saved profile."
- S2 (R-IDENT, #2716 v3 verbatim): "how a session identifies an edited snapshot that isn't a saved profile, what survives resume, and what happens when the saved profile it came from changes."
- S3 (#3840 §1): copy as authority, name as provenance; snapshot has no `profiles.json` entry, cannot be made default, is not listed as a store profile.
- S4 (#3840 §2): v1-additive shape `{"kind":"bind","origin":"user","name","modelProfiles","snapshot":true,"sourceDigest"?,"startup"?}`; closed origin set unchanged; v1 reader decodes it as `bound` with identical routing.
- S5 (#3840 §3): Use in this session with unsaved edits binds the edited copy as a private snapshot and writes nothing to `profiles.json`; without edits, behavior unchanged (no `snapshot` marker).
- S6 (#3840 §4): resume replays the copy (no re-freeze, no store lookup); clear follows A2 §3; Make default acts on saved profiles only; follow mode routes the bind as v1; reviewers route the same copy (A1 parity).
- S7 (#3840 §5-6): #2231 definition-drift notice suppressed for snapshots; `sourceDigest` present + current source digest differs → one informational source-changed notice at launch; deleted source → no notice; routing screen label `name (snapshot)` with `◉`.
- S8 (#3840 §7): tests through public interfaces; vendored v1 fixture replays every new shape beside the new version; "no store write" asserted by full `profiles.json` byte comparison; blocked launch asserts transcript gains no entry.
- S9 (R-SCOPE, #2716 v3 verbatim): "#3484 stays separate. It fixes saving the current default without changing an already-bound session. It doesn't block B1 or bring the `models.json` migration into scope."

## Tasks

- T1 (S3,S4,S8): codec — `snapshot` marker + optional `sourceDigest` on bind payloads, decode/encode, v1-fixture parity tests. Route: inline. Commit: dc97155b9 (65/65 focused + 457/457 family)
- T2 (S5,S6,S8): use-session dirty-draft path binds snapshot without store write; resume/clear/reviewer/follow lifecycle tests. Route: inline. Commit: 7f2a2cce9 (4/4 new + 100/100 regression)
- T3 (S7,S8): snapshot label, drift suppression, source-changed notice + tests. Route: gentle-ai-worker (mxhjzzcc-2-je4u) + parent panel wiring. Commit: c7e17501f (89/89 + 59/59)
- T4 (S2,S8): docs/session-profile-format.md reconciliation + full acceptance matrix green. Route: inline. Commit: c7e17501f (matrix 725/725, typecheck 0 diagnostics)

## Log

- L1 (user, verbatim): "bueno vamos a tomar la posta nosotros ... que se vayan a cagar. Como avanzamos con esto? Explora lo que pide el epic, hagamos un roadmap ODD si no existe y metamos pata"
- L2: Exploration done (explorer map + #2742/#2716/#2583 reads). Roadmap ODD already exists as index #2716 (v3); no new index created.
- L3: Spec published as #3840; index revision v4 appended linking it. Three decisions requested in the spec await Juan's approval: (1) copy as authority, (2) use-session dirty-draft surface, (3) source-changed notice.
- L4: #2583 was closed by stale automation with no agreed contract; B2/B3 will carry their own.
- L5 (user decisions, 2026-12-10): las 3 decisiones del spec aprobadas tal cual recomienda #3840 (copia como autoridad; use-session dirty-draft bind snapshot sin guardar; notice source-changed vía sourceDigest, borrado silencioso). Registradas en #3840 comment 7586332080.
- L6: T2 implementation boundary (technical, parent-owned): workflow toggles (orchestratorMode/controlledEngineering) keep their persist-before-bind behavior; they persist the SAVED routing, never the draft. B1 changes only the routing-draft path. Desktop RPC always passes the stored definition, so it never binds a snapshot.
- L7: T3 worker evidence: RED 84/89 → GREEN 89/89 (freeze + v1-compat), extension regression 59/59. Worker flagged the panel list marker; parent resolution: `buildProfileListItems` has NO production callers (tests only) — left untouched. The live routing screen (RoutingTablePanel) gets `sessionBoundSnapshot` wired from `sessionLaunchProfile`; the bound row keeps ◉ and its sentence reads "Used in this session as an edited snapshot (not saved)." The `name (snapshot)` label convention lives where labels exist: sessionProfileLabel (status line, desktop feed), pinned by T3.
- L8: source-changed notice wording (worker-pinned): `el Gentleman: the saved profile "NAME" changed since this session's snapshot; this session keeps its edited copy. Open /gentle:profiles to review or save it.`
- L9: Slice boundary: 534 authored lines in 3 commits (dc97155b9, 7f2a2cce9, c7e17501f) past the ~400-line slice; delivery shape (chained PR) decided when publishing. Risk: item 3 (shared label/notice/resolution code existing explicit bindings also use; gated by snapshot===true and pinned by preserved tests).
