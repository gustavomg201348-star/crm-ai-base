import { readFile } from "node:fs/promises";
import type { AuthorityDatabase } from "./conversation-authority-storage";

const bootstraps = new WeakMap<AuthorityDatabase["db"], Promise<void>>();
export const sqliteActivationGuards = [
  "chatbot_activation_company_initial", "chatbot_activation_company_audited", "chatbot_activation_control_initial",
  "chatbot_activation_control_audited", "chatbot_activation_event_insert", "chatbot_activation_apply_event",
  "chatbot_activation_event_no_update", "chatbot_activation_event_no_delete", "chatbot_activation_control_no_delete",
  "chatbot_activation_session_guard", "chatbot_activation_session_immutable", "chatbot_activation_outbound_guard",
  "chatbot_activation_dispatch_guard", "chatbot_activation_authority_insert", "chatbot_activation_authority_update",
  "chatbot_activation_company_revision", "chatbot_activation_control_revision"
] as const;
export async function activationDatabase(database: AuthorityDatabase) {
  if (database.provider === "sqlite") {
    let bootstrap = bootstraps.get(database.db);
    if (!bootstrap) {
      bootstrap = (async () => {
        const sql = await readFile("prisma/sqlite/chatbot-activation-guards.sql", "utf8");
        await database.db.$transaction(async tx => {
          for (const statement of sql.trim().split(/\r?\n-- statement\r?\n/)) await tx.$executeRawUnsafe(statement);
        });
      })();
      bootstraps.set(database.db, bootstrap);
      void bootstrap.catch(() => bootstraps.delete(database.db));
    }
    await bootstrap;
  }
  return database;
}
