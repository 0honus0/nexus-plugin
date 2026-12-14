import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, ref, shallowRef } from 'vue';
import { usePrivateKeyUpload } from '../../../shared/browser/credentials/use-private-key-upload.ts';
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

test('file reads cannot replace later text or a replacement input, even if the old read fails', async () => {
	for (const action of ['type', 'replace', 'unmount', 'finish']) {
		const scope = effectScope();
		const task = Promise.withResolvers();
		const field = shallowRef({
			value: 'selected',
			isConnected: true,
			files: [
				{
					size: 1,

					text: () => task.promise,
				},
			],
		});
		const draft = ref({ privateKey: 'original' });
		const owner = new AbortController();
		const { readingKey, upload } = scope.run(() => usePrivateKeyUpload(field, owner.signal, draft, assert.fail));
		const pending = upload();
		assert.equal(readingKey.value, true);
		if (action === 'type') {
			draft.value.privateKey = 'typed';
			assert.equal(field.value.value, '');
		}
		if (action === 'replace') field.value = undefined;
		if (action === 'unmount') scope.stop();
		assert.equal(readingKey.value, action === 'finish');
		if (action === 'replace') task.reject(new Error('late error'));
		else task.resolve('file');
		await pending;
		assert.equal(draft.value.privateKey, action === 'type' ? 'typed' : action === 'finish' ? 'file' : 'original');
		assert.equal(readingKey.value, false);
		scope.stop();
	}
});
