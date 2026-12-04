import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { Pool } from "pg";

import * as schema from "../database/schema";
import { getMigrationCount, getMigrationsConfig, getPendingCount } from "./common";

export type NodePostgresMigrationInput = string | Pool;

function getPool(input: NodePostgresMigrationInput): { pool: Pool; shouldClose: boolean } {
  if (typeof input === "string") {
    return { pool: new pg.Pool({ connectionString: input }), shouldClose: true };
  }
  return { pool: input, shouldClose: false };
}

/** Reports historical records requiring operator or fulfillment reconciliation before upgrade. */
export async function getUpgradeIssues(pool: Pool): Promise<{ id: string; reason: string }[]> {
  const { rows } = await pool.query<{ legacy: boolean }>(
    "select to_regclass('public.polr_refund') is not null and to_regclass('public.polr_provider_account') is null as legacy",
  );
  if (!rows[0]?.legacy) return [];
  const query = await readFile(new URL("./review-0.0.7.sql", import.meta.url), "utf8");
  return (await pool.query<{ id: string; reason: string }>(query)).rows;
}

/** Applies pending migrations after checking the historical payment ledger. */
export async function migrateDatabase(input: NodePostgresMigrationInput): Promise<void> {
  const { pool, shouldClose } = getPool(input);
  try {
    const issues = await getUpgradeIssues(pool);
    if (issues.length)
      throw new Error("Reconcile historical records before upgrading: " + JSON.stringify(issues));
    await migrate(drizzle(pool, { schema }), getMigrationsConfig(import.meta.url));
  } finally {
    if (shouldClose) await pool.end();
  }
}

export async function getPendingMigrationCount(input: NodePostgresMigrationInput): Promise<number> {
  const { pool, shouldClose } = getPool(input);
  const totalMigrations = getMigrationCount(import.meta.url);

  try {
    const result = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM public.polr_migrations",
    );
    const appliedCount = result.rows[0]?.count ?? 0;
    return getPendingCount(totalMigrations, appliedCount);
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") return totalMigrations;
    throw error;
  } finally {
    if (shouldClose) await pool.end();
  }
}
