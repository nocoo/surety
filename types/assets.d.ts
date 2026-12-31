// Static asset modules imported with Bun loaders (`with { type: "text" | "file" }`).
declare module "*.sql" {
	const content: string;
	export default content;
}

declare module "*.pdf" {
	const path: string;
	export default path;
}

declare module "*.png" {
	const path: string;
	export default path;
}
