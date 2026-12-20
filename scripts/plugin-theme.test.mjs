import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('a standalone plugin keeps native light-dark() without host build variables', (t) => {
	const cwd = mkdtempSync(join(tmpdir(), 'nexus-plugin-theme-'));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const plugin = join(cwd, 'plugins/theme');
	const browser = join(plugin, 'src/browser');
	mkdirSync(browser, { recursive: true });
	writeFileSync(
		join(plugin, 'package.json'),
		JSON.stringify({ nexus: { entry: { frontend: 'dist/browser/index.js' } } }),
	);
	writeFileSync(join(browser, 'index.ts'), "import './theme.css'; export function activate() {}");
	writeFileSync(
		join(browser, 'theme.css'),
		'.card { --surface: light-dark(var(--ui-surface), #252138); background: var(--surface); }',
	);

	execFileSync(process.execPath, [join(import.meta.dirname, 'build.mjs')], { cwd });
	const css = readFileSync(join(plugin, 'dist/browser/index.css'), 'utf8');
	assert.match(css, /light-dark\(/u);
	assert.doesNotMatch(css, /--lightningcss-(?:light|dark)/u);
});
