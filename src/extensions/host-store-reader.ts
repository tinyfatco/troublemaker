import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStoreReaderToolDefinitions } from "../tools/store-reader.js";

export default function hostStoreReaderExtension(pi: ExtensionAPI): void {
	for (const tool of createStoreReaderToolDefinitions()) {
		pi.registerTool(tool);
	}
}
