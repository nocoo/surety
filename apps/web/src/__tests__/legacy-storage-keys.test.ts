import { afterEach, describe, expect, it } from "bun:test";

import {
	legacyStorageKey,
	migrateLegacyStorageKeys,
	readPersistedValue,
} from "@/hooks/use-persisted-state";

function memoryStorage(values: Record<string, string>) {
	const store = new Map(Object.entries(values));
	return {
		get length() {
			return store.size;
		},
		key: (index: number) => [...store.keys()][index] ?? null,
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
		removeItem: (key: string) => void store.delete(key),
		clear: () => store.clear(),
	};
}

afterEach(() => {
	delete (globalThis as { window?: unknown }).window;
});

describe("legacy Surety storage key compatibility", () => {
	it("maps future keys back to their pre-rename Surety names", () => {
		expect(legacyStorageKey("future:environment-mode")).toBe("surety:environment-mode");
		expect(legacyStorageKey("future-filter-insured")).toBe("surety-filter-insured");
		expect(legacyStorageKey("basalt-accent")).toBeNull();
	});

	it("reads a value written under the legacy key when the new key is absent", () => {
		const localStorage = memoryStorage({ "surety-filter-insured": "42" });
		(globalThis as { window?: unknown }).window = { localStorage };
		expect(readPersistedValue("future-filter-insured")).toBe("42");
		localStorage.setItem("future-filter-insured", "7");
		expect(readPersistedValue("future-filter-insured")).toBe("7");
	});

	it("copies legacy keys at startup without overwriting existing future values", () => {
		const localStorage = memoryStorage({
			"surety:environment-mode": "e2e",
			"future:environment-mode": "demo",
			"surety-filter-asset": "12",
			"surety:sidebar-collapsed": "true",
		});
		(globalThis as { window?: unknown }).window = { localStorage };
		migrateLegacyStorageKeys();
		expect(localStorage.getItem("future:environment-mode")).toBe("demo");
		expect(localStorage.getItem("future-filter-asset")).toBe("12");
		expect(localStorage.getItem("future:sidebar-collapsed")).toBe("true");
		expect(localStorage.getItem("surety-filter-asset")).toBe("12");
	});
});
