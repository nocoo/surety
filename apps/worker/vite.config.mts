import { resolve } from "node:path";

import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const persistState = process.env.SURETY_PERSIST_TO ? { path: process.env.SURETY_PERSIST_TO } : true;

export default defineConfig({
	publicDir: "static",
	plugins: [cloudflare({ persistState })],
	resolve: {
		alias: {
			"bun:sqlite": resolve(import.meta.dirname, "src/lib/bun-sqlite-stub.ts"),
		},
	},
	build: {
		sourcemap: false,
	},
});
