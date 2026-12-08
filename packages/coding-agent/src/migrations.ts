/**
 * Migrations that run on startup.
 */

import { migrateAzureProvider, migrateAzureProviderAsync } from "./migrations-azure.js";

/** Run the startup migrations. Called once on startup, and again for a project trusted after startup. */
export function runMigrations(cwd: string, options?: { projectTrusted?: boolean }): void {
	migrateAzureProvider(cwd, options);
}

/** {@link runMigrations} without blocking the event loop. */
export async function runMigrationsAsync(cwd: string, options?: { projectTrusted?: boolean }): Promise<void> {
	await migrateAzureProviderAsync(cwd, options);
}
