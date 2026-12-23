import { PRODUCT_APP_CHANNEL_PREFIX } from "./adapters/web.js";
import type { PlatformAdapter } from "./adapters/types.js";

/** Tell the channel why a run threw. The product app reports a generic error from the run result instead. */
export async function postRunFailure(
	platform: Pick<PlatformAdapter, "postMessage">,
	channel: string,
	message: string,
): Promise<void> {
	if (channel.startsWith(PRODUCT_APP_CHANNEL_PREFIX)) return;
	try {
		await platform.postMessage(channel, `⚠ Run failed: ${message}`);
	} catch { /* best-effort */ }
}
