import { bindings, defineConfig } from "cf/config";

export const WORKER_COMPATIBILITY_DATE = "2025-06-01";
export const WORKER_COMPATIBILITY_FLAGS = ["nodejs_compat"] as const;

export default defineConfig((ctx) => {
	const isLocal = ctx.mode === "test";

	return {
		worker: {
			name: isLocal ? "surety-local" : "surety",
			compatibilityDate: WORKER_COMPATIBILITY_DATE,
			compatibilityFlags: [...WORKER_COMPATIBILITY_FLAGS],
			entrypoint: "src/index.ts",
			workersDev: false,
			previewUrls: false,
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/api/*"],
			},
			...(isLocal ? {} : { domains: ["surety.hexly.ai", "surety-api.hexly.ai"] }),
			env: isLocal
				? {
						ENVIRONMENT: bindings.text("local"),
						LOCAL_MODE: bindings.text(process.env.SURETY_LOCAL_MODE ?? "e2e"),
						LOCAL_EXTERNAL_ORIGIN: bindings.text(process.env.SURETY_LOCAL_EXTERNAL_ORIGIN ?? ""),
						LOCAL_ACCESS_JWKS: bindings.text(process.env.SURETY_LOCAL_ACCESS_JWKS ?? ""),
						CF_ACCESS_TEAM_DOMAIN: bindings.text(
							process.env.SURETY_CF_ACCESS_TEAM_DOMAIN ?? "surety-fixture.invalid",
						),
						CF_ACCESS_AUD: bindings.text(process.env.SURETY_CF_ACCESS_AUD ?? ""),
						DB: bindings.d1({
							name: "surety-local",
							id: "00000000-0000-4000-8000-000000000001",
						}),
						ATTACHMENTS: bindings.r2({
							name: "surety-local",
						}),
						ASSETS: bindings.assets(),
					}
				: {
						ENVIRONMENT: bindings.text("production"),
						DB: bindings.d1({
							name: "surety-db",
							id: "9e57f832-0c6f-4456-8706-612f2965a66c",
						}),
						ATTACHMENTS: bindings.r2({
							name: "surety",
						}),
						ASSETS: bindings.assets(),
					},
		},
	};
});
