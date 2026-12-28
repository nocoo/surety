export function searchShortcutLabel(platform?: string): string {
	const value = platform ?? (typeof navigator === "undefined" ? "" : navigator.platform);
	return /mac|iphone|ipad|ipod/i.test(value) ? "⌘K" : "Ctrl+K";
}
