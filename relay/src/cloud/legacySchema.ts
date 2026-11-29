import type { CloudD1Database } from "./identityRepository.js";

/** The authorizing statement must not run until the schema is one of these two shapes. */
export type LegacySchemaMode = "pre-native" | "isolated";

export class LegacySchemaError extends Error {
  constructor() {
    super("legacy schema unavailable");
    this.name = "LegacySchemaError";
  }
}

const PROBE = `SELECT
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_accounts') AS accounts,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_sessions') AS sessions,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_devices') AS devices,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_pairing_tickets') AS tickets,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_auth_challenges') AS challenges,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='cloud_pairing_approve_create_device') AS claim_trigger,
  (SELECT COUNT(*) FROM pragma_table_info('cloud_sessions') WHERE name='beta_invitation_hash') AS session_beta,
  (SELECT COUNT(*) FROM pragma_table_info('cloud_pairing_tickets') WHERE name='beta_start_hash') AS ticket_beta,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_beta_invitations') AS invites,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='cloud_beta_pairing_starts') AS starts,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='cloud_beta_invitation_immutable') AS invite_trigger,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='cloud_beta_pairing_binding_immutable') AS binding_trigger,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_cloud_beta_pairing_single_use') AS single_use,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='cloud_beta_pairing_owner_consistent') AS owner_trigger`;

type ProbeRow = Record<string, unknown>;

function flag(value: unknown): 0 | 1 {
  const parsed = Number(value);
  if (parsed !== 0 && parsed !== 1) throw new LegacySchemaError();
  return parsed;
}

/**
 * Probe once, then use the matching statement. A database error, a partial
 * 0004 shape, or an unknown catalog throws. Callers must not catch this and
 * retry without the isolation predicates.
 */
export async function legacySchemaMode(db: CloudD1Database): Promise<LegacySchemaMode> {
  let row: ProbeRow | null;
  try {
    row = await db.prepare(PROBE).first<ProbeRow>();
  } catch (error) {
    if (error instanceof LegacySchemaError) throw error;
    throw new LegacySchemaError();
  }
  if (!row) throw new LegacySchemaError();
  const core = ["accounts", "sessions", "devices", "tickets", "challenges", "claim_trigger"].map((key) => flag(row?.[key]));
  const beta = ["session_beta", "ticket_beta", "invites", "starts", "invite_trigger", "binding_trigger", "single_use", "owner_trigger"]
    .map((key) => flag(row?.[key]));
  if (core.every((value) => value === 1) && beta.every((value) => value === 0)) return "pre-native";
  if (core.every((value) => value === 1) && beta.every((value) => value === 1)) return "isolated";
  throw new LegacySchemaError();
}

/** Empty on the pre-0004 schema. Unknown modes fail closed instead of dropping the clause. */
export function isolatedClause(mode: LegacySchemaMode, clause: string): string {
  switch (mode) {
    case "isolated":
      return clause;
    case "pre-native":
      return "";
    default: {
      const unreachable: never = mode;
      throw unreachable;
    }
  }
}
