import { useCallback, useEffect, useRef, useState } from "react";

/** Maps a renamed storage key back to the pre-rename Surety key for reads. */
export function legacyStorageKey(key: string): string | null {
	if (key.startsWith("future:")) return `surety:${key.slice("future:".length)}`;
	if (key.startsWith("future-")) return `surety-${key.slice("future-".length)}`;
	return null;
}

export function readPersistedValue(key: string): string | null {
	if (typeof window === "undefined") return null;
	try {
		const storage = window.localStorage;
		const current = storage.getItem(key);
		if (current !== null) return current;
		const legacy = legacyStorageKey(key);
		return legacy === null ? null : storage.getItem(legacy);
	} catch {
		return null;
	}
}

/**
 * A useState replacement that persists the value to localStorage.
 * Uses lazy initializer to read from localStorage on first render.
 *
 * @param key - localStorage key
 * @param defaultValue - fallback when no stored value exists
 */
export function usePersistedState<T extends string>(
	key: string,
	defaultValue: T,
): [T, (value: T) => void] {
	const [value, setValue] = useState<T>(() => {
		if (typeof window === "undefined") return defaultValue;
		const stored = readPersistedValue(key);
		return stored !== null ? (stored as T) : defaultValue;
	});

	// Track whether the initial render has completed to avoid
	// writing the default value back to localStorage on mount.
	const isInitialRender = useRef(true);

	// Persist to localStorage on change
	useEffect(() => {
		if (isInitialRender.current) {
			isInitialRender.current = false;
			return;
		}
		try {
			if (value === defaultValue) {
				localStorage.removeItem(key);
			} else {
				localStorage.setItem(key, value);
			}
		} catch {
			// localStorage unavailable
		}
	}, [key, value, defaultValue]);

	const setPersistedValue = useCallback((newValue: T) => {
		setValue(newValue);
	}, []);

	return [value, setPersistedValue];
}

/**
 * Copies values written by the pre-rename Surety app from `surety:*` /
 * `surety-*` keys to the matching `future` keys once at startup. Existing
 * future values always win; legacy keys are left in place.
 */
export function migrateLegacyStorageKeys(): void {
	if (typeof window === "undefined") return;
	try {
		const storage = window.localStorage;
		const additions: Array<[string, string]> = [];
		for (let index = 0; index < storage.length; index++) {
			const key = storage.key(index);
			if (!key) continue;
			let next: string | null = null;
			if (key.startsWith("surety:")) next = `future:${key.slice("surety:".length)}`;
			else if (key.startsWith("surety-")) next = `future-${key.slice("surety-".length)}`;
			if (next === null || storage.getItem(next) !== null) continue;
			const value = storage.getItem(key);
			if (value !== null) additions.push([next, value]);
		}
		for (const [key, value] of additions) storage.setItem(key, value);
	} catch {
		// Web Storage unavailable; callers fall back to defaults.
	}
}
