import type { Database, Statement } from "bun:sqlite";

export type D1Param = string | number | null | ArrayBuffer | ArrayBufferView;

export interface D1Meta {
	duration: number;
	changes: number;
	last_row_id: number;
	rows_read: number;
	rows_written: number;
	changed_db: boolean;
	size_after: number;
}

export interface D1Result<T = Record<string, unknown>> {
	results: T[];
	success: true;
	meta: D1Meta;
}

function normalizeParam(value: unknown): string | number | null | Uint8Array {
	if (value === undefined || value === null) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value))
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (typeof value === "bigint") return Number(value);
	return value as string | number;
}

function meta(changes = 0, lastRowId = 0): D1Meta {
	return {
		duration: 0,
		changes,
		last_row_id: lastRowId,
		rows_read: 0,
		rows_written: changes,
		changed_db: changes > 0,
		size_after: 0,
	};
}

class SqliteD1Statement {
	constructor(
		private readonly db: Database,
		private readonly sql: string,
		private readonly params: unknown[] = [],
	) {}

	bind(...values: unknown[]): SqliteD1Statement {
		return new SqliteD1Statement(this.db, this.sql, values);
	}

	private bound(): unknown[] {
		return this.params.map(normalizeParam);
	}

	private statement(): Statement {
		return this.db.query(this.sql);
	}

	allRows(): Record<string, unknown>[] {
		return this.statement().all(...this.bound()) as Record<string, unknown>[];
	}

	allSync(): D1Result {
		const statement = this.statement();
		const rows = statement.all(...this.bound()) as Record<string, unknown>[];
		return { results: rows, success: true, meta: meta() };
	}

	async first(column?: string): Promise<unknown> {
		const row = this.statement().get(...this.bound()) as Record<string, unknown> | null;
		if (!row) return null;
		if (column !== undefined) return row[column] ?? null;
		return row;
	}

	async run(): Promise<D1Result> {
		const info = this.statement().run(...this.bound());
		return {
			results: [],
			success: true,
			meta: meta(Number(info.changes), Number(info.lastInsertRowid)),
		};
	}

	async all(): Promise<D1Result> {
		return this.allSync();
	}

	async raw(options?: { columnNames?: boolean }): Promise<unknown[][]> {
		const statement = this.statement();
		const rows = statement.values(...this.bound()) as unknown[][];
		if (options?.columnNames) return [statement.columnNames as string[], ...rows];
		return rows;
	}
}

/**
 * Minimal D1Database implementation over bun:sqlite for the in-process desktop
 * runtime. Only the surface used by Drizzle's D1 driver and the Worker routes
 * is implemented.
 */
export class SqliteD1 {
	constructor(readonly sqlite: Database) {}

	prepare(sql: string): SqliteD1Statement {
		return new SqliteD1Statement(this.sqlite, sql);
	}

	async batch(statements: SqliteD1Statement[]): Promise<D1Result[]> {
		const execute = this.sqlite.transaction(() => statements.map((s) => s.allSync()));
		return execute();
	}

	async exec(sql: string): Promise<{ count: number; duration: number }> {
		const start = performance.now();
		this.sqlite.exec(sql);
		const count = sql.split(";").filter((part) => part.trim()).length;
		return { count, duration: performance.now() - start };
	}

	async dump(): Promise<ArrayBuffer> {
		throw new Error("D1 dump is not supported by the desktop runtime");
	}
}
