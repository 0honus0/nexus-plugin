import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const branch = 'main';

function gh(args) {
	return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function viewRelease(tag) {
	try {
		return JSON.parse(gh(['release', 'view', tag, '--json', 'isDraft,assets']));
	} catch (cause) {
		if (cause.stderr?.includes('release not found')) return undefined;
		throw cause;
	}
}

function checkIntegrity(file, integrity) {
	const actual = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
	if (actual !== integrity) throw new Error(`Release asset has a different checksum: ${basename(file)}`);
}

export function downloadReleaseAsset(tag, file, directory) {
	if (!viewRelease(tag)?.assets.some(({ name }) => name === file)) return undefined;
	gh(['release', 'download', tag, '--pattern', file, '--dir', directory]);
	return join(directory, file);
}

function publishAsset(tag, path, metadata) {
	let release = viewRelease(tag);
	if (!release) {
		const flags = metadata.package.version.split('+', 1)[0].includes('-') ? ['--prerelease'] : [];
		gh(['release', 'create', tag, '--verify-tag', '--draft', '--latest=false', '--title', tag, ...flags]);
		release = viewRelease(tag);
	}
	if (!release.assets.some(({ name }) => name === metadata.file)) {
		if (!release.isDraft) throw new Error(`Published release is missing its expected asset: ${tag}`);
		gh(['release', 'upload', tag, path]);
	}

	// Retrying a tag must never replace bytes already available at its versioned URL.
	const directory = mkdtempSync(join(tmpdir(), 'nexus-release-'));
	try {
		gh(['release', 'download', tag, '--pattern', metadata.file, '--dir', directory]);
		checkIntegrity(join(directory, metadata.file), metadata.integrity);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	if (release.isDraft) gh(['release', 'edit', tag, '--draft=false', '--latest=false']);

	const asset = viewRelease(tag)?.assets.find(({ name }) => name === metadata.file);
	if (!asset?.url) throw new Error(`Published release asset is unavailable: ${tag}`);
	return asset.url;
}

function git(...args) {
	return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function verifyReleaseSource(source, main) {
	const sha = /^[a-f0-9]{40}$/u;
	if (!sha.test(source) || !sha.test(main)) throw new Error('Expected full release source and main SHAs');
	try {
		git('merge-base', '--is-ancestor', source, main);
		git('diff', '--quiet', source, main, '--', '.', ':(exclude)catalog.json');
	} catch (cause) {
		throw new Error(`main has changed since the release source ${source}`, { cause });
	}
}

function currentMain(source) {
	if (git('rev-parse', 'HEAD') !== source) throw new Error('The release workflow must use its planned main commit');
	git('fetch', '--no-tags', 'origin', 'refs/heads/main');
	verifyReleaseSource(source, git('rev-parse', 'FETCH_HEAD'));
	return JSON.parse(git('show', 'FETCH_HEAD:catalog.json'));
}

function readTag(tag) {
	try {
		return JSON.parse(gh(['api', '--method', 'GET', `repos/${process.env.GH_REPO}/git/ref/tags/${tag}`]));
	} catch (cause) {
		if (cause.stderr?.includes('(HTTP 404)')) return undefined;
		throw cause;
	}
}

function ensureTag(tag, source, head) {
	const ref = `refs/tags/${tag}`;
	if (!/^[a-f0-9]{40}$/u.test(source)) throw new Error('Expected a full package source SHA');
	git('merge-base', '--is-ancestor', source, head);
	let existing = readTag(tag);
	if (!existing) {
		if (source !== head) throw new Error(`The recovery tag ${tag} is missing`);
		try {
			gh([
				'api',
				'--method',
				'POST',
				`repos/${process.env.GH_REPO}/git/refs`,
				'-f',
				`ref=${ref}`,
				'-f',
				`sha=${source}`,
			]);
		} catch (cause) {
			// A previous attempt may have created the tag before its response was lost.
			if (!readTag(tag)) throw cause;
		}
		existing = readTag(tag);
	}
	if (existing?.ref !== ref) throw new Error(`Unexpected tag object: ${tag}`);
	let object = existing.object;
	if (object.type === 'tag') {
		const annotated = JSON.parse(
			gh(['api', '--method', 'GET', `repos/${process.env.GH_REPO}/git/tags/${object.sha}`]),
		);
		object = annotated.object;
	}
	if (object.type !== 'commit' || object.sha !== source)
		throw new Error(`Tag ${tag} already points to different source`);
}

export function addVersion(catalog, version) {
	const id = version.package.name;
	const current = catalog.find((entry) => entry.id === id);
	if (!current) return [...catalog, { id, versions: [version] }];

	const previous = current.versions.find((entry) => entry.package.version === version.package.version);
	if (previous) {
		if (!isDeepStrictEqual(previous, version))
			throw new Error(`Catalog version already exists: ${id}@${version.package.version}`);
		return catalog;
	}
	return catalog.map((entry) => (entry === current ? { ...entry, versions: [...entry.versions, version] } : entry));
}

export async function updateCatalog(version, env = process.env, head) {
	const repository = env.GH_REPO;
	const url = `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${repository}`;
	const headers = {
		accept: 'application/vnd.github+json',
		authorization: `Bearer ${env.GH_TOKEN}`,
		'cache-control': 'no-cache',
		'content-type': 'application/json',
		'x-github-api-version': '2022-11-28',
	};

	function request(path, method = 'GET', body) {
		return fetch(url + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
	}

	for (let attempt = 0; attempt < 6; attempt++) {
		const response = await request('/contents/catalog.json?ref=' + branch);
		if (!response.ok) throw new Error(`Cannot read catalog on ${branch}: ${response.status}`);
		const current = await response.json();
		if (typeof current.sha !== 'string' || !current.sha) throw new Error(`Catalog on ${branch} has no file SHA`);
		const catalog = JSON.parse(Buffer.from(current.content, 'base64').toString('utf8'));
		const updated = addVersion(catalog, version);
		if (catalog === updated) return;

		// The file SHA makes this an atomic update. On conflict merge with the new index.
		if (head) currentMain(head);
		const saved = await request('/contents/catalog.json', 'PUT', {
			message: `Publish ${version.package.name}@${version.package.version}`,
			branch,
			content: Buffer.from(JSON.stringify(updated, null, 2) + '\n').toString('base64'),
			sha: current.sha,
		});
		if (saved.ok) return;
		if (saved.status !== 409 && saved.status !== 422)
			throw new Error(`Cannot update catalog: ${saved.status} ${await saved.text()}`);
		await delay(250 * 2 ** attempt);
	}
	throw new Error('Catalog update conflicted repeatedly. Retry the same plugin release.');
}

async function publish(tag, destination, source, head) {
	const metadata = JSON.parse(readFileSync(join(destination, 'metadata.json'), 'utf8'));
	const expectedFile = `${tag.split('/')[0]}-${metadata.package.version}.tgz`;
	if (
		!/^[a-z0-9][a-z0-9-]*\/v[0-9][0-9A-Za-z.+-]*$/u.test(tag) ||
		metadata.package.private ||
		metadata.file !== expectedFile ||
		basename(metadata.file) !== metadata.file ||
		!tag.endsWith('/v' + metadata.package.version)
	)
		throw new Error('Release tag does not match the artifact metadata');
	const path = join(destination, metadata.file);
	checkIntegrity(path, metadata.integrity);
	const catalog = currentMain(head);
	if (
		catalog.some(
			({ id, versions }) =>
				id === metadata.package.name &&
				versions.some((entry) => entry.package.version === metadata.package.version),
		)
	) {
		console.log(`Already published ${metadata.package.name}@${metadata.package.version}`);
		return;
	}
	ensureTag(tag, source, head);
	const tarball = publishAsset(tag, path, metadata);
	await updateCatalog(
		{ package: metadata.package, distributions: [{ tarball, integrity: metadata.integrity }] },
		process.env,
		head,
	);
	console.log(`Published ${metadata.package.name}@${metadata.package.version}`);
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
	const [tag, destination, source, head] = process.argv.slice(2);
	await publish(tag, destination, source, head);
}
