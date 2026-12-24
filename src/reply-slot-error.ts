/** Plain text for a reply Hostd could not start because every slot stayed busy. */
export function replySlotErrorText(message: string): string | undefined {
	if (!/\bopenai_(?:context|customer|global)_concurrency_limited\b/.test(message)) return undefined;
	return "I got your message, but too many replies were already running, so I couldn't start this one. Please send it again in a minute.";
}
