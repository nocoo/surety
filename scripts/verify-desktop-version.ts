import { existsSync } from "node:fs";
import { resolve } from "node:path";

interface VersionSource {
	label: string;
	path: string;
	version: string | undefined;
}

function rootFromArgs(): string {
	const index = process.argv.indexOf("--root");
	if (index >= 0) {
		const value = process.argv[index + 1];
		if (!value) throw new Error("--root requires a directory argument");
		return resolve(value);
	}
	return resolve(import.meta.dirname, "..");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
	return JSON.parse(await Bun.file(path).text()) as Record<string, unknown>;
}

function versionFromCargoToml(text: string): string | undefined {
	const start = text.indexOf("[package]");
	if (start < 0) return undefined;
	const afterHeader = text.slice(start + "[package]".length);
	const nextSection = afterHeader.search(/^\[/m);
	const section = nextSection >= 0 ? afterHeader.slice(0, nextSection) : afterHeader;
	return /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
}

function versionFromCargoLock(text: string, packageName: string): string | undefined {
	for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
		const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
		if (name === packageName) return /^version\s*=\s*"([^"]+)"/m.exec(block)?.[1];
	}
	return undefined;
}

const root = rootFromArgs();
const sources: VersionSource[] = [];

const rootPackagePath = resolve(root, "package.json");
sources.push({
	label: "package.json",
	path: rootPackagePath,
	version: (await readJson(rootPackagePath)).version as string | undefined,
});

const desktopPackagePath = resolve(root, "apps/desktop/package.json");
sources.push({
	label: "apps/desktop/package.json",
	path: desktopPackagePath,
	version: (await readJson(desktopPackagePath)).version as string | undefined,
});

const tauriConfigPath = resolve(root, "apps/desktop/src-tauri/tauri.conf.json");
sources.push({
	label: "apps/desktop/src-tauri/tauri.conf.json",
	path: tauriConfigPath,
	version: (await readJson(tauriConfigPath)).version as string | undefined,
});

const cargoTomlPath = resolve(root, "apps/desktop/src-tauri/Cargo.toml");
const cargoToml = await Bun.file(cargoTomlPath).text();
sources.push({
	label: "apps/desktop/src-tauri/Cargo.toml",
	path: cargoTomlPath,
	version: versionFromCargoToml(cargoToml),
});

const cargoLockPath = resolve(root, "apps/desktop/src-tauri/Cargo.lock");
if (existsSync(cargoLockPath)) {
	const cargoLock = await Bun.file(cargoLockPath).text();
	sources.push({
		label: "apps/desktop/src-tauri/Cargo.lock (surety-desktop)",
		path: cargoLockPath,
		version: versionFromCargoLock(cargoLock, "surety-desktop"),
	});
}

const width = Math.max(...sources.map((source) => source.label.length));
for (const source of sources)
	console.log(`${source.label.padEnd(width)}  ${source.version ?? "<missing>"}`);

const expected = sources[0]?.version;
if (!expected) {
	console.error("Desktop version check failed: root package.json has no version");
	process.exit(1);
}
const mismatched = sources.filter((source) => source.version !== expected);
if (mismatched.length > 0) {
	console.error(
		`Desktop version mismatch: expected ${expected} from root package.json, got ${mismatched
			.map((source) => `${source.label}=${source.version ?? "<missing>"}`)
			.join(", ")}`,
	);
	process.exit(1);
}
console.log(`Desktop version check passed: ${expected}`);
