import type { TurnRecord } from "../types.js";

export function formatTurnJson(record: TurnRecord): string {
  return JSON.stringify(record);
}
