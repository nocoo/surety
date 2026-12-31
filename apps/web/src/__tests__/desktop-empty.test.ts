import { describe, expect, test } from "bun:test";

import { DESKTOP_START_STEPS, shouldShowDesktopEmptyState } from "@/lib/desktop-empty";

describe("desktop empty library guidance", () => {
	test("shows only for an empty desktop library", () => {
		expect(shouldShowDesktopEmptyState(true, { memberCount: 0, policyCount: 0 })).toBe(true);
		expect(shouldShowDesktopEmptyState(false, { memberCount: 0, policyCount: 0 })).toBe(false);
		expect(shouldShowDesktopEmptyState(true, { memberCount: 1, policyCount: 0 })).toBe(false);
		expect(shouldShowDesktopEmptyState(true, { memberCount: 0, policyCount: 1 })).toBe(false);
	});

	test("provides the three onboarding steps with existing routes", () => {
		expect(DESKTOP_START_STEPS).toHaveLength(3);
		expect(
			DESKTOP_START_STEPS.flatMap((step) => step.actions.map((action) => action.href)),
		).toEqual(["/members", "/assets", "/insurers", "/policies"]);
	});
});
