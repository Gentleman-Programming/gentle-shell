import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createNanProviderConfig, NAN_PROVIDER_ID } from "../lib/nan-provider.ts";

export default function registerNanProvider(pi: ExtensionAPI): void {
	let modelRegistry: ExtensionContext["modelRegistry"] | undefined;
	let syncedName: string | undefined;
	const provider = createNanProviderConfig({
		onPlanNameChange: () => syncPlanName(),
	});
	const initialName = provider.name;

	// Pi 1.8.0 has no metadata-only provider update API, and provider-composer.js:396 snapshots
	// `base.name` into a string when models.json overrides compose the provider. Registration
	// APIs restart an offline refresh (model-runtime.js:646-654) that passes an empty stored
	// credential, discarding NAN_API_KEY discovery. Instead, update the composed provider object
	// that ModelRuntime/ModelRegistry.getProvider returns (model-registry.js:66-67) in place;
	// its `name` is a writable own property (provider-composer.js:394-396) and UI reads it live.
	// The extension context arrives on session_start; before a context exists (or in hosts that
	// never start a session) the composed label stays stale until Pi's next recomposition.
	function syncPlanName(): void {
		const composed = modelRegistry?.getProvider(NAN_PROVIDER_ID);
		// Without a models.json overlay Pi serves this provider object directly; its getter is live.
		if (!composed || composed === provider) return;
		const liveName = provider.name;
		if (syncedName === undefined) {
			syncedName = liveName;
			// A first observed name that is neither the live label nor our initial label belongs
			// to an explicit models.json name, which keeps precedence and is never overwritten.
			if (composed.name !== liveName && composed.name !== initialName) return;
		} else if (composed.name !== syncedName) {
			return;
		}
		if (composed.name !== liveName) (composed as { name: string }).name = liveName;
		syncedName = liveName;
	}

	pi.on("session_start", (_event, ctx) => {
		modelRegistry = ctx.modelRegistry;
		syncedName = undefined;
		syncPlanName();
	});
	pi.registerProvider(provider);
}
