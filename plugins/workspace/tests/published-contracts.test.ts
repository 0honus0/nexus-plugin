import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { it } from 'vitest';
import { pluginFixture } from '../../test/tests/host.js';
import repository from '../../../package.json' with { type: 'json' };

const exec = promisify(execFile);
const root = new URL('../../../', import.meta.url);

it('compiles an outside author project with the published plugin contracts', async () => {
	const project = await mkdtemp(join(tmpdir(), 'nexus-plugin-consumer-'));
	try {
		const tarballs: Record<string, string> = {};
		for (const name of ['ssh', 'credentials', 'connections', 'remote-tools', 'workspace']) {
			const id = '@nexus-terminal/' + name;
			const fixture = pluginFixture(new URL(`plugins/${name}/`, root), id);
			const archive = fixture.archive ?? join(project, `${name}.tgz`);
			if (!fixture.archive) await exec('pnpm', ['--dir', fixture.directory, 'pack', '--out', archive]);
			tarballs[id] = 'file:' + archive;
		}
		const sdk = fileURLToPath(new URL(repository.devDependencies['nexus-terminal'].slice('file:'.length), root));
		await Promise.all([
			copyFile(new URL('./fixtures/published-consumer.ts', import.meta.url), join(project, 'consumer.ts')),
			copyFile(
				new URL('./fixtures/PublishedFileList.vue', import.meta.url),
				join(project, 'PublishedFileList.vue'),
			),
			writeFile(
				join(project, 'package.json'),
				JSON.stringify({
					name: 'nexus-independent-consumer',
					private: true,
					type: 'module',
					dependencies: { 'nexus-terminal': 'file:' + sdk, ...tarballs },
					devDependencies: {
						'@types/node': repository.devDependencies['@types/node'],
						vue: repository.devDependencies.vue,
					},
				}),
			),
			writeFile(
				join(project, 'tsconfig.json'),
				JSON.stringify({
					compilerOptions: {
						target: 'ES2023',
						module: 'NodeNext',
						lib: ['ES2023', 'DOM', 'DOM.Iterable'],
						types: ['node'],
						strict: true,
						verbatimModuleSyntax: true,
						noEmit: true,
					},
					include: ['consumer.ts', 'PublishedFileList.vue'],
				}),
			),
		]);
		await exec('pnpm', ['install', '--ignore-scripts'], { cwd: project });
		await exec(process.execPath, [fileURLToPath(new URL('node_modules/vue-tsc/bin/vue-tsc.js', root))], {
			cwd: project,
		});
		await exec(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				`import assert from 'node:assert/strict';
				import { UiButton } from 'nexus-terminal/browser/ui';
				import { RemoteCommandSchema } from '@nexus-terminal/remote-tools/remote-tools-types';
				assert.ok(UiButton);
				assert.equal(RemoteCommandSchema.parse({ executable: 'true' }).executable, 'true');
				for (const entry of ['@nexus-terminal/ssh/ssh-api', '@nexus-terminal/connections/connections-api', '@nexus-terminal/credentials/credentials-api', '@nexus-terminal/workspace/file-manager-api'])
					await assert.rejects(import(entry), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });`,
			],
			{ cwd: project },
		);
	} catch (cause) {
		if (cause instanceof Error && 'stdout' in cause && typeof cause.stdout === 'string' && cause.stdout)
			throw new Error(cause.stdout, { cause });
		throw cause;
	} finally {
		await rm(project, { recursive: true, force: true });
	}
}, 90_000);
