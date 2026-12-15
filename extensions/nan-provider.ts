import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createNanProviderConfig } from "../lib/nan-provider.ts";

export default function registerNanProvider(pi: ExtensionAPI): void {
	const provider = createNanProviderConfig({
		// A models.json overlay makes Pi compose this provider and freeze its name at compose
		// time, so the plan only appears once Pi recomposes: re-register on plan changes.
		onPlanNameChange: () => pi.registerProvider(provider),
	});
	pi.registerProvider(provider);
}
