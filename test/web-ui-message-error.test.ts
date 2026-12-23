import assert from 'node:assert/strict';
import test from 'node:test';
import { messageErrorText } from '../ui/src/messageError.ts';

test('a refused follow-up reads as a sentence, not a code', () => {
	const text = messageErrorText('{"error":"too_many_runs"}', 429);
	assert.match(text, /wasn't sent/);
	assert.doesNotMatch(text, /too_many_runs|[{}]/);
});

test('other failures keep what the server said', () => {
	assert.equal(messageErrorText('{"error":"busy"}', 409), '{"error":"busy"}');
	assert.equal(messageErrorText('Bad Gateway', 502), 'Bad Gateway');
	assert.equal(messageErrorText('null', 500), 'null');
	assert.equal(messageErrorText('', 500), 'HTTP 500');
});
