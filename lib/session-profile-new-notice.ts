import type { SessionProfileStartupState } from "./session-profile-persistence.ts";

export interface LeftBehindProfileNoticeOptions {
	/** The session profile the previous session left behind on `/new`, if any. */
	dropped: string | undefined;
	/** The startup state this session froze at its own start; `undefined` when unknown. */
	startup: SessionProfileStartupState | undefined;
	/** Whether the session follows the current defaults (`GENTLE_PI_PROFILE_FOLLOW`) instead of freezing. */
	follow: boolean;
	/** The current default profile's name; called only for a follow session without a startup state. */
	resolveFollowDefault: () => string | undefined;
}

/**
 * gentle-shell#3639: `/new` is a clean start and does not inherit a session-scoped profile. This returns the notice
 * naming the profile it left behind and the one the new session uses, or `undefined` when nothing was left behind or
 * the new session uses that same profile. A follow session never freezes, so it compares with the current default.
 */
export function leftBehindProfileNotice(options: LeftBehindProfileNoticeOptions): string | undefined {
	const { dropped, startup } = options;
	if (dropped === undefined) return undefined;
	let followed: { name?: string } | undefined;
	if (startup === undefined && options.follow) {
		try {
			followed = { name: options.resolveFollowDefault() };
		} catch { /* The current defaults stay unknown. */ }
	}
	const startedOn = startup !== undefined && startup !== "none" ? startup.name : followed?.name;
	if (dropped === startedOn) return undefined;
	const known = startup !== undefined || followed !== undefined;
	const uses = startedOn !== undefined ? `"${startedOn}"` : known ? "no profile" : "its default profile";
	return `Session profile "${dropped}" applied only to the previous session; this new session uses ${uses}. To use "${dropped}" here, open /gentle:profiles and choose Use in this session.`;
}
