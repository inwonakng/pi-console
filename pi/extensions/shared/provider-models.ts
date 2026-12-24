import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readExtensionSettings } from "./read-extension-settings.mjs";

export type ProviderModel = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];

/** Text models with working credentials for the active session model's provider. */
export function availableTextModels(ctx: ExtensionContext, provider: string): ProviderModel[] {
	return ctx.modelRegistry.getAvailable()
		.filter((model) => model.provider === provider && model.input.includes("text"));
}

/** Configured candidates in order, plus failures already known for skipped ones.
 * Undefined means the section has no entry for this provider. */
export function configuredModels(ctx: ExtensionContext, section: "auto-title" | "auto-permission", provider: string):
	{ models: ProviderModel[]; failures: string[] } | undefined {
	const providerModels = readExtensionSettings()[section]?.["provider-models"];
	if (!providerModels || !Object.hasOwn(providerModels, provider)) return undefined;
	const available = availableTextModels(ctx, provider);
	const models: ProviderModel[] = [];
	const failures: string[] = [];
	for (const id of providerModels[provider]) {
		const model = available.find((candidate) => candidate.id === id);
		if (model) models.push(model);
		else failures.push(`configured model ${provider}/${id} is not an available text model (check ${section}.provider-models in your pi-console config file)`);
	}
	return { models, failures };
}
