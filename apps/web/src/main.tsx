import { LinkProvider, ThemeProvider } from "@nocoo/basalt";
import { AccentProvider } from "@nocoo/basalt/providers/accent";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link as RouterLink, RouterProvider } from "react-router";

import { App } from "./App";
import { initializeEnvironment } from "./hooks/local-environment";
import { migrateLegacyStorageKeys } from "./hooks/use-persisted-state";
import "./globals.css";

migrateLegacyStorageKeys();

try {
	await initializeEnvironment();
} catch (error) {
	const notice = document.createElement("p");
	notice.setAttribute("role", "alert");
	notice.textContent = `本地环境启动失败，请检查启动器日志后刷新：${error instanceof Error ? error.message : "未知错误"}`;
	document.body.append(notice);
	throw error;
}

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

// Single catch-all data route delegating to <App/>'s nested <Routes>.
// We need a data router (not <BrowserRouter>) so child pages can use
// useBlocker for unsaved-edit guards (settings page); Routes/Route
// inside <App/> stay unchanged.
const router = createBrowserRouter([{ path: "*", element: <App /> }]);

try {
	if (localStorage.getItem("basalt-accent") === "vermilion") {
		localStorage.setItem("basalt-accent", "primary");
	}
} catch {
	// Ignore unavailable localStorage.
}

function BasaltLinkAdapter({
	href,
	className,
	children,
	...props
}: {
	href: string;
	className?: string;
	children?: React.ReactNode;
}) {
	return (
		<RouterLink to={href} className={className} {...props}>
			{children}
		</RouterLink>
	);
}

createRoot(root).render(
	<StrictMode>
		<ThemeProvider>
			<AccentProvider
				defaultAccent="primary"
				paletteOverrides={{ primary: { light: "15 85% 52%", dark: "15 65% 48%" } }}
			>
				<LinkProvider render={BasaltLinkAdapter}>
					<RouterProvider router={router} />
				</LinkProvider>
			</AccentProvider>
		</ThemeProvider>
	</StrictMode>,
);
