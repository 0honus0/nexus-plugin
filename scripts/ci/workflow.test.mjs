import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planReleases, releasePlugin, selectPlugins } from './plugins.mjs';
import { addVersion, updateCatalog } from './publish.mjs';

function plugin(name, dependencies = [], privatePackage = false) {
	const scope = '@nexus-terminal/';
	return {
		name,
		manifest: {
			name: scope + name,
			version: '0.1.3',
			private: privatePackage,
			nexus: { dependsOn: Object.fromEntries(dependencies.map((dependency) => [scope + dependency, '^0.1.0'])) },
		},
	};
}

const plugins = new Map(
	[
		plugin('ssh'),
		plugin('credentials', ['ssh']),
		plugin('connections', ['credentials']),
		plugin('test', [], true),
	].map((entry) => [entry.manifest.name, entry]),
);

test('matches changed plugins and transitive dependents without unrelated test jobs', () => {
	assert.deepEqual(selectPlugins(plugins, ['plugins/ssh/src/node/index.ts']), ['connections', 'credentials', 'ssh']);
	assert.deepEqual(selectPlugins(plugins, ['plugins/test/tests/setup.ts']), ['test']);
	assert.deepEqual(selectPlugins(plugins, []), []);
});

test('shared files and removed plugin directories trigger the whole matrix', () => {
	const all = ['connections', 'credentials', 'ssh', 'test'];
	assert.deepEqual(selectPlugins(plugins, ['pnpm-lock.yaml']), all);
	assert.deepEqual(selectPlugins(plugins, ['plugins/removed/package.json']), all);
	assert.deepEqual(selectPlugins(plugins, [], true), all);
});

test('updating only the root catalog leaves the plugin matrix empty', () => {
	assert.deepEqual(selectPlugins(plugins, ['catalog.json']), []);
	const ssh = 'plugins/ssh/src/node/index.ts';
	assert.deepEqual(selectPlugins(plugins, ['catalog.json', ssh]), selectPlugins(plugins, [ssh]));
	assert.deepEqual(selectPlugins(plugins, ['catalog.json', 'pnpm-lock.yaml']), selectPlugins(plugins, [], true));
});

test('a version tag selects one public plugin with a matching version', () => {
	assert.equal(releasePlugin(plugins, 'ssh/v0.1.3').manifest.name, '@nexus-terminal/ssh');
	for (const tag of ['v0.1.3', 'ssh/v0.1.2', 'test/v0.1.3', '../v0.1.3', 'ssh/v0.1.3/extra'])
		assert.throws(() => releasePlugin(plugins, tag));
});

test('plans unpublished versions in dependency order and skips published versions', () => {
	const reversed = new Map([...plugins].reverse());
	const catalog = [
		{
			id: '@nexus-terminal/ssh',
			versions: [{ package: { version: '0.1.3' } }],
		},
	];
	assert.deepEqual(
		planReleases(reversed, catalog).map(({ plugin }) => plugin),
		['credentials', 'connections'],
	);
	assert.deepEqual(planReleases(plugins, catalog, 'ssh', '0.1.3'), []);
	assert.throws(() => planReleases(plugins, catalog, 'test'), /private/u);
	assert.throws(() => planReleases(plugins, catalog, 'ssh', '0.1.4'), /Current version/u);
});

test('merges new versions without changing published versions or other entries', () => {
	const published = {
		package: { name: '@nexus-terminal/ssh', version: '0.1.3' },
		distributions: [{ tarball: 'https://example.test/ssh.tgz', integrity: 'sha512-original' }],
	};
	const nextSsh = { ...published, package: { ...published.package, version: '0.1.4' } };
	const oidc = { ...published, package: { name: '@nexus-terminal/oidc', version: '0.1.0' } };
	const before = addVersion([], published);
	const after = addVersion(addVersion(before, oidc), nextSsh);

	assert.deepEqual(
		after.map(({ versions }) => versions),
		[[published, nextSsh], [oidc]],
	);
	assert.deepEqual(before[0].versions, [published]);
	assert.equal(addVersion(after, structuredClone(published)), after);
	assert.throws(() => addVersion(after, { ...published, distributions: [] }), /already exists/u);
});

test('retries a catalog write conflict on main against the other release’s version', async (context) => {
	const ssh = { package: { name: '@nexus-terminal/ssh', version: '0.1.3' }, distributions: [] };
	const oidc = { package: { name: '@nexus-terminal/oidc', version: '0.1.0' }, distributions: [] };

	const content = (catalog, sha) =>
		Response.json({ sha, content: Buffer.from(JSON.stringify(catalog)).toString('base64') });

	const catalog = addVersion([], oidc);
	const api = 'https://api.github.com/repos/test/repository/contents/catalog.json';
	const fetch = context.mock.method(globalThis, 'fetch', (url, request) => {
		assert.equal(url, api + (request.method === 'GET' ? '?ref=main' : ''));
		switch (fetch.mock.callCount()) {
			case 0:
				return content([], 'before');
			case 1:
				assert.equal(request.method, 'PUT');
				assert.equal(JSON.parse(request.body).branch, 'main');
				assert.equal(JSON.parse(request.body).sha, 'before');
				return new Response(null, { status: 409 });
			case 2:
				return content(catalog, 'after');
			case 3: {
				const update = JSON.parse(request.body);
				assert.equal(update.branch, 'main');
				assert.equal(update.sha, 'after');
				assert.deepEqual(JSON.parse(Buffer.from(update.content, 'base64')), addVersion(catalog, ssh));
				return new Response(null, { status: 200 });
			}
			default:
				assert.fail('unexpected catalog request');
		}
	});
	await updateCatalog(ssh, { GH_REPO: 'test/repository', GH_TOKEN: 'test-token' });
	assert.equal(fetch.mock.callCount(), 4);
});

test('requires an existing root catalog on main', async (context) => {
	const fetch = context.mock.method(globalThis, 'fetch', (url, request) => {
		assert.match(url, /\/contents\/catalog\.json\?ref=main$/u);
		assert.equal(request.method, 'GET');
		return new Response(null, { status: 404 });
	});
	const ssh = { package: { name: '@nexus-terminal/ssh', version: '0.1.3' }, distributions: [] };
	await assert.rejects(
		updateCatalog(ssh, { GH_REPO: 'test/repository', GH_TOKEN: 'test-token' }),
		/Cannot read catalog on main: 404/u,
	);
	assert.equal(fetch.mock.callCount(), 1);
});
