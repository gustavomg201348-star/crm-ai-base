export function isMaintenanceMode(env?: { QEVORA_MAINTENANCE_MODE?: string }): boolean;
export class MaintenanceModeError extends Error {}
export function requireWriterMode(): void;
