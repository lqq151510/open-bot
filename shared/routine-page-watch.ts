export interface RoutinePageSource {
  url: string;
  fingerprint: string;
  readAt: number;
  pendingAt?: number;
  blockedSince?: number;
  pausedAt?: number;
  /** A single private-chat notice covers all sources paused together on this computer. */
  pauseNoticeId?: string;
}

/** Public text from each page is compared against its last successful read. Only fingerprints are stored. */
export interface RoutinePageWatch {
  sources: RoutinePageSource[];
  cooldownMinutes: number;
  reportedAt?: number;
}
