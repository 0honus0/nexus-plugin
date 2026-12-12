import assert from 'node:assert/strict';
import test from 'node:test';
import { requestDesktopSession } from '../src/browser/desktop-session-client.ts';

const input = { connectionId: crypto.randomUUID(), mode: 'guacamole', display: { width: 960, height: 640, dpi: 96 } };
const probeId = 'A'.repeat(43);
const pending = { kind: 'pending', probeId };

test('RDP admission polls once per attempt until the original probe completes', async () => {
	const calls = [];
	const http = {
		async json(path, schema, options) {
			calls.push(path);
			assert.deepEqual(JSON.parse(options.body), path === '/sessions' ? input : { probeId });
			return schema.parse({ result: calls.length < 3 ? pending : { kind: 'guacamole', ticket: 'B'.repeat(43) } });
		},

		request: assert.fail,
	};
	const result = await requestDesktopSession(http, input, new AbortController().signal);
	assert.equal(result.kind, 'guacamole');
	assert.deepEqual(calls, ['/sessions', '/sessions/poll', '/sessions/poll']);
});

test('a late admission after view disposal is cancelled without polling', async () => {
	const controller = new AbortController();
	const reply = Promise.withResolvers();
	const calls = [];
	const http = {
		async json(path, schema) {
			calls.push(path);
			return schema.parse(await reply.promise);
		},

		async request(path, options) {
			calls.push([path, JSON.parse(options.body), options.signal.aborted]);
		},
	};
	const session = requestDesktopSession(http, input, controller.signal);
	controller.abort();
	reply.resolve({ result: pending });
	await assert.rejects(session, { name: 'AbortError' });
	assert.deepEqual(calls, ['/sessions', ['/sessions/cancel', { probeId }, false]]);
});

test('aborting an in-flight poll cancels only that probe', async () => {
	const controller = new AbortController();
	const polling = Promise.withResolvers();
	const cancellations = [];
	const http = {
		async json(path, schema, options) {
			if (path === '/sessions') return schema.parse({ result: pending });
			polling.resolve();
			return new Promise((_, reject) =>
				options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }),
			);
		},

		async request(path, options) {
			cancellations.push([path, JSON.parse(options.body), options.signal.aborted]);
		},
	};
	const session = requestDesktopSession(http, input, controller.signal);
	await polling.promise;
	controller.abort();
	await assert.rejects(session, { name: 'AbortError' });
	assert.deepEqual(cancellations, [['/sessions/cancel', { probeId }, false]]);
});
