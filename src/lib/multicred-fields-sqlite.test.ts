import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("additive SQLite migration preserves legacy nulls, civil dates and checks", () => {
  const directory = mkdtempSync(join(tmpdir(), "qevora-fields-sqlite-"));
  const DATABASE_URL = "file:" + join(directory, "synthetic.db").replace(/\\/g, "/");
  const execute = (sql: string) => execFileSync(process.execPath, [
    resolve("node_modules/prisma/build/index.js"), "db", "execute", "--schema", "prisma/schema.prisma", "--stdin"
  ], { input: sql, env: { ...process.env, DATABASE_URL }, stdio: ["pipe", "pipe", "pipe"] });
  try {
    execute('CREATE TABLE "Proposal" (id TEXT PRIMARY KEY, "companyId" TEXT, amount DECIMAL); INSERT INTO "Proposal" VALUES (\'synthetic\',\'synthetic-company\',1234.56);');
    execute(readFileSync("prisma/sqlite/multicred-proposal-fields.sql", "utf8"));
    execute(`CREATE TABLE Assertions (ok INTEGER CHECK (ok=1));
      INSERT INTO Assertions SELECT CASE WHEN "grossAmount" IS NULL AND "endorsementDate" IS NULL AND amount=1234.56 THEN 1 ELSE 0 END FROM "Proposal" WHERE id='synthetic';
      UPDATE "Proposal" SET "grossAmount"=0.29,"endorsementDate"='2000-02-29' WHERE id='synthetic';
      INSERT INTO Assertions SELECT CASE WHEN "grossAmount"=0.29 AND "endorsementDate"='2000-02-29' AND amount=1234.56 THEN 1 ELSE 0 END FROM "Proposal" WHERE id='synthetic';`);
    for (const value of ["1900-02-29", "2026-02-30", "2026-01-01T00:00:00Z", "0000-01-01"]) {
      assert.throws(() => execute(`UPDATE "Proposal" SET "endorsementDate"='${value}' WHERE id='synthetic';`));
    }
    assert.throws(() => execute('UPDATE "Proposal" SET "grossAmount"=-0.01;'));
    execute(`UPDATE "Proposal" SET "grossAmount"=NULL,"endorsementDate"=NULL;
      INSERT INTO Assertions SELECT CASE WHEN "grossAmount" IS NULL AND "endorsementDate" IS NULL AND amount=1234.56 THEN 1 ELSE 0 END FROM "Proposal" WHERE id='synthetic';`);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
