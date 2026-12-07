export const SOLO_SESSION_END_MS = 6000;

export interface SoloPresencePerson {
  self: boolean;
}

export interface SoloSessionStatus {
  connected: boolean;
  queuedUpdates: number;
}

export interface SoloSessionWatch {
  hadPartner: boolean;
  soloSince: number | null;
}

export function createSoloSessionWatch(): SoloSessionWatch {
  return { hadPartner: false, soloSince: null };
}

/** True once the session has been alone for SOLO_SESSION_END_MS after its
 *  partners LEFT. `explicitLeave` must say the last partner(s) to go chose
 *  Leave/End: presence alone can't tell a departure from a partner whose
 *  laptop slept or whose Wi-Fi dropped for a minute (the store just expires
 *  them), and ending on that ended live sessions for both users. */
export function observeSoloSessionPresence(
  watch: SoloSessionWatch,
  peers: readonly SoloPresencePerson[],
  status: SoloSessionStatus,
  explicitLeave: boolean,
  now = Date.now(),
): boolean {
  const hasPartner = peers.some((p) => !p.self);
  if (hasPartner) {
    watch.hadPartner = true;
    watch.soloSince = null;
    return false;
  }

  if (!watch.hadPartner || !explicitLeave || !status.connected || status.queuedUpdates > 0) {
    watch.soloSince = null;
    return false;
  }

  if (watch.soloSince === null) {
    watch.soloSince = now;
    return false;
  }

  return now - watch.soloSince >= SOLO_SESSION_END_MS;
}
