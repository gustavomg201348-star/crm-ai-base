import { readFile } from "node:fs/promises";
import type { PrismaClient } from "@prisma/client";
import type { TriggerDatabase } from "./chatbot-trigger-binding.service";

const bootstraps = new WeakMap<PrismaClient, Promise<void>>();
export async function triggerDatabase(db: PrismaClient): Promise<TriggerDatabase> {
  const provider = process.env.DATABASE_URL?.startsWith("file:") ? "sqlite" : "postgresql";
  if (provider === "sqlite") {
    let bootstrap = bootstraps.get(db);
    if (!bootstrap) {
      bootstrap = (async () => {
        const sql = await readFile("prisma/sqlite/chatbot-trigger-binding-guards.sql", "utf8");
        for (const statement of sql.trim().split(/\r?\n-- statement\r?\n/)) await db.$executeRawUnsafe(statement);
      })();
      bootstraps.set(db, bootstrap);
      void bootstrap.catch(() => bootstraps.delete(db));
    }
    await bootstrap;
  }
  return { db, provider };
}
