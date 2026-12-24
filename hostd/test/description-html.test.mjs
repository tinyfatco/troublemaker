import assert from "node:assert/strict";
import test from "node:test";
import { descriptionHtml, descriptionMatches, isPlainDescription } from "../src/description-html.mjs";

test("plain text becomes paragraphs and line breaks", () => {
	assert.equal(descriptionHtml("A mug.\nHolds 12 oz.\n\n\nMade by hand.\r\n"), "<p>A mug.<br>Holds 12 oz.</p>\n<p>Made by hand.</p>");
});

test("nothing in the text can become a tag, attribute or entity", () => {
	for (const text of [
		"<script>alert(1)</script>",
		"<img src=x onerror=alert(1)>",
		"</p><iframe src='https://example.com'></iframe><p>",
		"&lt;b&gt; &#60;b&#62; &amp;lt;",
		"javascript:alert(1) \" onclick=\"x",
		"Size < 5 in & > 2 in, it's \"oat\"",
		"{{ product.price }} {% raw %}",
	]) {
		const html = descriptionHtml(text);
		assert.deepEqual(html.match(/<[^>]*>/g), ["<p>", "</p>"]);
		assert.doesNotMatch(html.slice(3, -4), /[<>"']/);
		assert.equal(descriptionMatches(html, text), true, text);
	}
});

test("the read-back accepts harmless rewriting by the store", () => {
	const text = "It's a mug & bowl.\nTwo pieces.\n\nCaf\u00e9 \u{1f469}\u200d\u{1f373} size: 5\u00a0in.";
	for (const html of [
		descriptionHtml(text),
		"<p>It's a mug &amp; bowl.<br />\nTwo pieces.</p>\n\n<p>Caf&#xe9; \u{1f469}\u200d\u{1f373} size: 5&nbsp;in.</p>\n",
		"<P>It&#39;s a mug & bowl.<BR>Two  pieces.</P><P>Caf\u00e9 \u{1f469}\u200d\u{1f373} size: 5&#160;in.</P>",
	]) assert.equal(descriptionMatches(html, text), true, html);
});

test("the read-back refuses anything the owner did not approve", () => {
	const text = "A mug.\n\nHolds 12 oz.";
	const good = descriptionHtml(text);
	assert.equal(descriptionMatches(good, text), true);
	for (const html of [
		"", "<p></p>", null, undefined,
		"A mug. Holds 12 oz.",
		"<p>A mug.</p>",
		"<p>A mug.</p><p>Holds 16 oz.</p>",
		"<p>A mug. Holds 12 oz.</p>",
		"<p>A mug.<br>Holds 12 oz.</p>",
		"<p>Holds 12 oz.</p><p>A mug.</p>",
		`${good}<p>Free shipping.</p>`,
		`${good}<p></p>`,
		`${good}Free shipping.`,
		`${good}<script>alert(1)</script>`,
		`${good}<!-- note -->`,
		`${good}<img src="https://example.com/x.png">`,
		good.replace("<p>", "<p style=\"display:none\">"),
		good.replace("A mug.", "<b>A mug.</b>"),
		good.replace("A mug.", "A mug.&zwj;"),
		good.replace("A mug.", "A mug.&#8203;"),
		good.replace("A mug.", "A\u00a0mug."),
		good.replace("</p>", ""),
		`${good}<p`,
	]) assert.equal(descriptionMatches(html, text), false, String(html));
	assert.equal(descriptionMatches("", ""), false);
	// Text that was escaped twice shows different words.
	assert.equal(descriptionMatches("<p>Mug &amp;amp; bowl</p>", "Mug & bowl"), false);
});

test("only a page of plain paragraphs and line breaks can be replaced", () => {
	for (const html of ["", "<p></p>", "<p>A mug.</p>", "<P>A mug.<BR/>12 oz &mdash; oat</P>\n<p>Handmade.<br /></p>"]) {
		assert.equal(isPlainDescription(html), true, html);
	}
	for (const html of [
		null, undefined,
		"<p><img src=\"https://example.com/x.png\"></p>",
		"<p><a href=\"https://example.com\">Care</a></p>",
		"<ul><li>Oat</li></ul>",
		"<table><tr><td>S</td></tr></table>",
		"<p><strong>A mug.</strong></p>",
		"<p class=\"lead\">A mug.</p>",
		"<div>A mug.</div>",
		"<pre>A mug.</pre>",
		"<p>A mug.</p><!-- size chart -->",
		"<p>A mug.</p><iframe src=\"https://example.com\"></iframe>",
		"<p>A mug.",
		"A mug.",
	]) assert.equal(isPlainDescription(html), false, String(html));
});
