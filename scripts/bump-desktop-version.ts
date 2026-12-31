import { existsSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(): { root: string; version: string } {
	const args = process.argv.slice(2);
	let root = resolve(import.meta.dirname, "..");
	let version: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--root") {
			const value = args[++index];
			if (!value) throw new Error("--root requires a directory argument");
			root = resolve(value);
		} else if (arg?.startsWith("--root=")) {
			root = resolve(arg.slice("--root=".length));
		} else if (arg && !arg.startsWith("-") && version === undefined) {
			version = arg;
		} else {
			throw new Error(`Unknown argument: ${arg ?? ""}`);
		}
	}
	if (!version)
		throw new Error("Usage: bun scripts/bump-desktop-version.ts <version> [--root <dir>]");
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))
		throw new Error(`Invalid semver version: ${version}`);
	return { root, version };
}

function replaceOnce(path: string, text: string, pattern: RegExp, replacement: string): string {
	const matches = text.match(
		new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
	);
	if (!matches || matches.length !== 1)
		throw new Error(`Expected exactly one version match in ${path}, found ${matches?.length ?? 0}`);
	return text.replace(pattern, replacement);
}

const { root, version } = parseArgs();
const updates: Array<{ path: string; update: (text: string) => string }> = [
	{
		path: resolve(root, "package.json"),
		update: (text) =>
			replaceOnce("package.json", text, /^(\s*"version"\s*:\s*")[^"]+(")/m, `$1${version}$2`),
	},
	{
		path: resolve(root, "apps/desktop/package.json"),
		update: (text) =>
			replaceOnce(
				"apps/desktop/package.json",
				text,
				/^(\s*"version"\s*:\s*")[^"]+(")/m,
				`$1${version}$2`,
			),
	},
	{
		path: resolve(root, "apps/desktop/src-tauri/tauri.conf.json"),
		update: (text) =>
			replaceOnce(
				"apps/desktop/src-tauri/tauri.conf.json",
				text,
				/^(\s*"version"\s*:\s*")[^"]+(")/m,
				`$1${version}$2`,
			),
	},
	{
		path: resolve(root, "apps/desktop/src-tauri/Cargo.toml"),
		update: (text) => {
			const start = text.indexOf("[package]");
			if (start < 0) throw new Error("Cargo.toml has no [package] section");
			const afterHeader = text.slice(start + "[package]".length);
			const nextSection = afterHeader.search(/^\[/m);
			const section = nextSection >= 0 ? afterHeader.slice(0, nextSection) : afterHeader;
			const updatedSection = replaceOnce(
				"apps/desktop/src-tauri/Cargo.toml",
				section,
				/^(version\s*=\s*")[^"]+(")/m,
				`$1${version}$2`,
			);
			return (
				text.slice(0, start + "[package]".length) +
				updatedSection +
				(nextSection >= 0 ? afterHeader.slice(nextSection) : "")
			);
		},
	},
	{
		path: resolve(root, "apps/desktop/src-tauri/Cargo.lock"),
		update: (text) => {
			const blocks = text.split(/(^\[\[package\]\]\s*$)/m);
			let updated = 0;
			for (let index = 1; index < blocks.length; index += 2) {
				const body = blocks[index + 1] ?? "";
				if (!/^name\s*=\s*"future-desktop"/m.test(body)) continue;
				blocks[index + 1] = replaceOnce(
					"apps/desktop/src-tauri/Cargo.lock",
					body,
					/^(version\s*=\s*")[^"]+(")/m,
					`$1${version}$2`,
				);
				updated++;
			}
			if (updated !== 1)
				throw new Error(
					`Expected exactly one future-desktop package in Cargo.lock, found ${updated}`,
				);
			return blocks.join("");
		},
	},
];

for (const entry of updates) {
	if (!existsSync(entry.path)) throw new Error(`Missing file: ${entry.path}`);
}

for (const entry of updates) {
	const original = await Bun.file(entry.path).text();
	const next = entry.update(original);
	if (next !== original) await Bun.write(entry.path, next);
	console.log(`updated ${entry.path}`);
}
console.log(`Desktop version bumped to ${version}`);
