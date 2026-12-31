import { describe, expect, it } from "bun:test";

import { searchShortcutLabel } from "../lib/platform";

describe("searchShortcutLabel", () => {
	it("uses Command on macOS platforms", () => {
		expect(searchShortcutLabel("MacIntel")).toBe("⌘K");
		expect(searchShortcutLabel("MacArm64")).toBe("⌘K");
	});

	it("uses Ctrl on Windows and Linux platforms", () => {
		expect(searchShortcutLabel("Win32")).toBe("Ctrl+K");
		expect(searchShortcutLabel("Linux x86_64")).toBe("Ctrl+K");
		expect(searchShortcutLabel("")).toBe("Ctrl+K");
	});
});
