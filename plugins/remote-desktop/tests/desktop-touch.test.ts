import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from '@playwright/test';
import ts from 'typescript';

test('touchpad moves relatively, scrolls, right-clicks and releases a drag on mode change', async () => {
	const source = await readFile(new URL('../src/browser/adapters/desktop-touch.ts', import.meta.url), 'utf8');
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
	});
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({ hasTouch: true });
		await page.setContent('<div style="position:absolute;left:40px;top:60px;width:200px;height:100px"></div>');
		const result = await page.evaluate(async (adapter) => {
			const moduleUrl = URL.createObjectURL(new Blob([adapter], { type: 'text/javascript' }));
			const { DesktopTouch } = await import(moduleUrl);
			URL.revokeObjectURL(moduleUrl);
			const surface = document.querySelector('div')!;
			const events: Array<[string, number, number, number, number]> = [];
			for (const type of ['mousedown', 'mousemove', 'mouseup', 'wheel']) {
				surface.addEventListener(type, (event) => {
					const { clientX, clientY, button, buttons } = event as MouseEvent;
					events.push([type, clientX, clientY, button, event instanceof WheelEvent ? event.deltaY : buttons]);
				});
			}

			const gestures = {
				send(type: string, coordinates: [number, number][]): void {
					const touches = coordinates.map(
						([clientX, clientY], identifier) =>
							new Touch({ target: surface, identifier, clientX, clientY }),
					);
					surface.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches }));
				},
			};

			const touch = new DesktopTouch(surface, surface, 'touchpad');
			gestures.send('touchstart', [[65, 75]]);
			gestures.send('touchmove', [[83, 85]]);
			gestures.send('touchend', []);
			const movement = events.splice(0);

			gestures.send('touchstart', [
				[80, 85],
				[105, 85],
			]);
			gestures.send('touchmove', [
				[80, 103],
				[105, 103],
			]);
			gestures.send('touchend', [[105, 103]]);
			gestures.send('touchmove', [[105, 108]]);
			gestures.send('touchend', []);
			const scroll = events.splice(0);

			gestures.send('touchstart', [
				[80, 85],
				[105, 85],
			]);
			gestures.send('touchend', []);
			const right = events.splice(0);

			gestures.send('touchstart', [[75, 80]]);
			gestures.send('touchend', []);
			const click = events.splice(0);
			gestures.send('touchstart', [[76, 80]]);
			gestures.send('touchmove', [[98, 89]]);
			touch.setMode('direct');
			gestures.send('touchmove', [[108, 99]]);
			gestures.send('touchend', []);
			const interrupted = events.splice(0);

			gestures.send('touchstart', [[80, 72]]);
			gestures.send('touchend', []);
			const direct = events.splice(0);

			surface.style.transformOrigin = 'top left';
			surface.style.transform = 'scale(0.5, 0.75)';
			gestures.send('touchstart', [[92, 90]]);
			surface.style.transform = 'none';
			gestures.send('touchend', []);
			const restored = events.splice(0);

			touch.close();
			gestures.send('touchstart', [[80, 72]]);
			gestures.send('touchend', []);
			return {
				movement,
				scroll,
				right,
				click,
				interrupted,
				direct,
				restored,
				afterClose: events,
				touchAction: surface.style.touchAction,
			};
		}, outputText);
		assert.deepEqual(result, {
			movement: [
				['mousemove', 140, 110, 0, 0],
				['mousemove', 158, 120, 0, 0],
			],
			scroll: [
				['mousemove', 158, 120, 0, 0],
				['wheel', 158, 120, 0, -18],
			],
			right: [
				['mousemove', 158, 120, 0, 0],
				['mousedown', 158, 120, 2, 2],
				['mouseup', 158, 120, 2, 0],
			],
			click: [
				['mousemove', 158, 120, 0, 0],
				['mousedown', 158, 120, 0, 1],
				['mouseup', 158, 120, 0, 0],
			],
			interrupted: [
				['mousemove', 158, 120, 0, 0],
				['mousedown', 158, 120, 0, 1],
				['mousemove', 180, 129, 0, 1],
				['mouseup', 180, 129, 0, 0],
			],
			direct: [
				['mousemove', 80, 72, 0, 0],
				['mousedown', 80, 72, 0, 1],
				['mouseup', 80, 72, 0, 0],
			],
			restored: [
				['mousemove', 92, 90, 0, 0],
				['mousedown', 144, 100, 0, 1],
				['mouseup', 144, 100, 0, 0],
			],
			afterClose: [],
			touchAction: '',
		});
	} finally {
		await browser.close();
	}
});
