/**
 * Turns an approved plain-text description into HTML, and checks HTML read back
 * from the store against that text. Nothing here talks to a store.
 */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0" };
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };

// Browsers show a run of ordinary spaces as one, so compare text the same way.
const shownLine = (value) => value.replace(/[ \t\n\r\f]+/g, " ").replace(/^ | $/g, "");

/** Paragraphs, each a list of lines. A blank line starts a new paragraph. */
function textParagraphs(text) {
	const paragraphs = [[]];
	for (const line of text.replace(/\r\n?/g, "\n").split("\n").map(shownLine)) {
		if (line) paragraphs.at(-1).push(line);
		else if (paragraphs.at(-1).length) paragraphs.push([]);
	}
	return paragraphs.filter((lines) => lines.length);
}

/** Every character is escaped, so the only tags are the <p> and <br> added here. */
export function descriptionHtml(text) {
	return textParagraphs(text)
		.map((lines) => `<p>${lines.map((line) => line.replace(/[&<>"']/g, (c) => ESCAPES[c])).join("<br>")}</p>`)
		.join("\n");
}

/** Decodes entities once. Returns null for anything it does not know. */
function decoded(value) {
	let known = true;
	const text = value.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));|&/gi, (match, decimal, hex, name) => {
		const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : 0;
		if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
		if (name && Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
		// A bare "&" is ordinary text. Any other unknown entity is not something we wrote.
		if (match === "&") return match;
		known = false;
		return match;
	});
	return known ? text : null;
}

/** Reads only <p> and <br> without attributes. Returns null for any other markup. */
function htmlParagraphs(html, readText = decoded) {
	const paragraphs = [];
	let lines = null;
	for (const part of html.split(/(<[^>]*>)/)) {
		if (/^<p>$/i.test(part)) {
			if (lines) return null;
			lines = [""];
		} else if (/^<\/p>$/i.test(part)) {
			if (!lines) return null;
			paragraphs.push(lines.map(shownLine));
			lines = null;
		} else if (/^<br ?\/?>$/i.test(part)) {
			if (!lines) return null;
			lines.push("");
		} else {
			if (/[<>]/.test(part)) return null;
			const text = readText(part);
			if (text === null) return null;
			if (lines) lines[lines.length - 1] += text;
			else if (shownLine(text)) return null;
		}
	}
	return lines ? null : paragraphs;
}

/**
 * True when replacing the page can lose nothing but its words: the HTML is only
 * <p> and <br> without attributes, or empty. Anything not recognised is refused.
 * Check this when making a card, and again on fresh HTML just before any change.
 */
export function isPlainDescription(html) {
	return typeof html === "string" && htmlParagraphs(html, (text) => text) !== null;
}

/**
 * True only when the store's HTML shows exactly the approved text: same words,
 * lines and paragraphs, with no other tags or attributes. Entity spelling and
 * spacing between tags may differ, because a store can rewrite those.
 */
export function descriptionMatches(html, approvedText) {
	if (typeof html !== "string" || typeof approvedText !== "string") return false;
	const expected = textParagraphs(approvedText);
	return expected.length > 0 && JSON.stringify(htmlParagraphs(html)) === JSON.stringify(expected);
}
