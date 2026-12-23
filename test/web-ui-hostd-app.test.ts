import assert from 'node:assert/strict';
import test from 'node:test';
import { isAppRoutine } from '../ui/src/eventLabel.ts';
import { hostdAppConsoleUrl, isHostdAppMode } from '../ui/src/console-api.ts';

test('detects only the authenticated Hostd app UI route', () => {
  assert.equal(isHostdAppMode('/api/troublemaker/ui'), true);
  assert.equal(isHostdAppMode('/api/troublemaker/ui/'), true);
  assert.equal(isHostdAppMode('/api/troublemaker/ui/assets/index-example.js'), true);
  assert.equal(isHostdAppMode('/agents/00000000-0000-4000-8000-000000000001/'), false);
});

test('maps the portable console contract onto the same-origin Hostd proxy', () => {
  const page = 'https://tinyfat.example/api/troublemaker/ui/?project=example-site';
  assert.equal(
    hostdAppConsoleUrl('/status', page),
    '/api/troublemaker/status?project=example-site',
  );
  assert.equal(
    hostdAppConsoleUrl('/events?limit=50&before=120', page),
    '/api/troublemaker/events?limit=50&before=120&project=example-site',
  );
  assert.equal(
    hostdAppConsoleUrl('/events/stream', page),
    '/api/troublemaker/events/stream?project=example-site',
  );
  assert.equal(
    hostdAppConsoleUrl('/messages', page),
    '/api/troublemaker/messages?project=example-site',
  );
  assert.throws(
    () => hostdAppConsoleUrl('/configure', page),
    /Unsupported Hostd app console endpoint/,
  );
});

test('does not forward an invalid project scope from the browser URL', () => {
  assert.equal(
    hostdAppConsoleUrl('/live?after=10', 'https://tinyfat.example/api/troublemaker/ui/?project=../other'),
    '/api/troublemaker/live?after=10',
  );
});

test('keeps API calls under the box and agent that served the page', () => {
  const page = 'https://tinyfat.example/api/u/abcde23456/scout/ui/?project=website';
  assert.equal(isHostdAppMode('/api/u/abcde23456/scout/ui/'), true);
  assert.equal(hostdAppConsoleUrl('/messages', page), '/api/u/abcde23456/scout/messages?project=website');
  assert.equal(isHostdAppMode('/api/u/abcde23456/ui/'), false);
  assert.equal(isHostdAppMode('/api/u/abcde23456/../troublemaker/ui/'), false);
});

test('tells app routines apart from other schedule names', () => {
	assert.equal(isAppRoutine('routine-7c97d543-98da-47c3-bad1-89fc42ecd86f'), true);
	assert.equal(isAppRoutine('daily-5am-checkin'), false);
	assert.equal(isAppRoutine('routine-invoices'), false);
});
