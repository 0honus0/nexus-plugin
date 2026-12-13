import assert from 'node:assert/strict';
import test from 'node:test';
import { readPrivateKey } from '../../../shared/browser/credentials/private-key.ts';
import { PrivateKeySecretSchema } from '../src/shared/credentials-types.ts';

test('private keys are checked by UTF-8 byte length and oversized uploads are rejected before reading', async () => {
	const fits = 'é'.repeat(32768);
	assert.ok(PrivateKeySecretSchema.safeParse({ privateKey: fits }).success);
	assert.equal(PrivateKeySecretSchema.safeParse({ privateKey: fits + 'x' }).success, false);
	const input = { isConnected: true, files: [{ size: 65537, text: assert.fail }], value: 'selected' };
	await assert.rejects(readPrivateKey(input, new AbortController().signal), { code: 'CREDENTIALS_FILE_TOO_LARGE' });
	assert.equal(input.value, '');
});

test('older reads cannot write to a newer selection or clear the input', async () => {
	const first = Promise.withResolvers();
	const second = Promise.withResolvers();
	const signal = new AbortController().signal;
	const input = {
		isConnected: true,
		files: [
			{
				size: 1,

				text: () => first.promise,
			},
		],
		value: 'selected',
	};
	const old = readPrivateKey(input, signal);
	input.files = [
		{
			size: 1,

			text: () => second.promise,
		},
	];
	const current = readPrivateKey(input, signal);
	first.resolve('a');
	assert.equal(await old, undefined);
	assert.equal(input.value, 'selected');
	second.resolve('b');
	assert.equal(await current, 'b');
	assert.equal(input.value, '');
});

test('a late read is discarded after a dialog unmount or view cancellation', async () => {
	for (const disposed of ['unmount', 'cancel']) {
		const controller = new AbortController();
		const read = Promise.withResolvers();
		const input = {
			isConnected: true,
			files: [
				{
					size: 1,

					text: () => read.promise,
				},
			],
		};
		const result = readPrivateKey(input, controller.signal);
		if (disposed === 'unmount') input.isConnected = false;
		else controller.abort();
		read.resolve('a');
		assert.equal(await result, undefined);
	}
});
