import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

interface R2PutOptions {
	httpMetadata?: { contentType?: string };
}

export interface R2ObjectBody {
	key: string;
	size: number;
	httpMetadata: { contentType?: string };
	body: ReadableStream<Uint8Array>;
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
}

function resolveKey(root: string, key: string): string {
	if (!key || key.includes("\\") || key.includes("\0")) throw new Error("Invalid storage key");
	const segments = key.split("/");
	if (
		segments.some(
			(segment) => !segment || segment === "." || segment === ".." || segment.includes(":"),
		)
	)
		throw new Error("Invalid storage key");
	const target = resolve(root, ...segments);
	const rel = relative(root, target);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Invalid storage key");
	return target;
}

/**
 * Minimal R2Bucket over the local filesystem. Object bodies and the optional
 * httpMetadata.contentType are persisted; R2-only features (range reads,
 * checksums, list cursors) are intentionally absent.
 */
export class LocalR2 {
	constructor(private readonly root: string) {}

	private async pathFor(key: string): Promise<string> {
		await mkdir(this.root, { recursive: true });
		return resolveKey(this.root, key);
	}

	async put(key: string, value: BodyInit, options?: R2PutOptions): Promise<R2ObjectBody> {
		const target = await this.pathFor(key);
		const bytes = await new Response(value).arrayBuffer();
		await mkdir(dirname(target), { recursive: true });
		const temp = `${target}.${randomUUID()}.tmp`;
		await writeFile(temp, new Uint8Array(bytes));
		await rename(temp, target);
		const contentType = options?.httpMetadata?.contentType;
		await writeFile(`${target}.metadata.json`, JSON.stringify(contentType ? { contentType } : {}));
		return this.describe(key, target, contentType);
	}

	async get(key: string): Promise<R2ObjectBody | null> {
		const target = await this.pathFor(key);
		const info = await stat(target).catch(() => null);
		if (!info?.isFile()) return null;
		return this.describe(key, target);
	}

	async head(key: string): Promise<Omit<R2ObjectBody, "body" | "arrayBuffer" | "text"> | null> {
		const object = await this.get(key);
		if (!object) return null;
		return { key: object.key, size: object.size, httpMetadata: object.httpMetadata };
	}

	async delete(key: string): Promise<void> {
		const target = await this.pathFor(key);
		await rm(target, { force: true });
		await rm(`${target}.metadata.json`, { force: true });
	}

	private async describe(key: string, target: string, contentType?: string): Promise<R2ObjectBody> {
		const info = await stat(target);
		let resolvedType = contentType;
		if (resolvedType === undefined) {
			const raw = await Bun.file(`${target}.metadata.json`)
				.text()
				.catch(() => "");
			if (raw) {
				try {
					resolvedType = (JSON.parse(raw) as { contentType?: string }).contentType;
				} catch {
					resolvedType = undefined;
				}
			}
		}
		return {
			key,
			size: info.size,
			httpMetadata: resolvedType ? { contentType: resolvedType } : {},
			body: Bun.file(target).stream(),
			arrayBuffer: () => Bun.file(target).arrayBuffer(),
			text: () => Bun.file(target).text(),
		};
	}
}
