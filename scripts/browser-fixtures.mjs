// The desktop can show a cached launcher while it loads the application.
// Only a ready button can open the application on the first click or tap.
export function applicationButton(page, name) {
	return page.getByRole('button', { name, exact: true }).and(page.locator(':not([aria-busy="true"])')).first();
}
