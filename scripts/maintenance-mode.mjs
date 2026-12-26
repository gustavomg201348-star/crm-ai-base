export function isMaintenanceMode(env = process.env) {
  return !["", "0", "false"].includes((env.QEVORA_MAINTENANCE_MODE ?? "").trim().toLowerCase());
}

export class MaintenanceModeError extends Error {
  constructor() {
    super("MAINTENANCE_MODE");
    this.name = "MaintenanceModeError";
  }
}

export function requireWriterMode() {
  if (isMaintenanceMode()) throw new MaintenanceModeError();
}
