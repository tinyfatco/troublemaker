/** Plain text for a model call that never got a slot. The agent may already have done part of the work. */
export function replySlotErrorText(message: string): string | undefined {
	if (!/\bopenai_(?:context|customer|global)_concurrency_limited\b/.test(message)) return undefined;
	return "Too many replies were running, so I had to stop. Ask me to continue in a minute.";
}
