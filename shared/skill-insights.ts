export type MatchPreference = "auto" | "prefer" | "manual";
export type SkillConflict = { name: string; kind: "duplicate" | "overlap" };

export interface LearningProgress {
  steps: number;
  threshold: number;
  reviewing: boolean;
  waiting: boolean;
}

/** Outcomes of direct turns that invoked or successfully read this version of a private skill. */
export interface SkillUsage {
  completed: number;
  incomplete: number;
  lastUsedAt?: number;
  implicit?: number;
}

export interface SkillQuality {
  trigger: boolean;
  procedure: boolean;
  verification: boolean;
  safeToSave: boolean;
}

export interface SkillRating {
  rating: SkillFeedback["rating"];
  at?: number;
}

export interface LearningEvent {
  name: string;
  revision: string;
  importedAt: string;
  action: "created" | "updated" | "restored" | "saved";
  gist: string;
  rating?: SkillRating;
  daily?: Record<string, SkillUsage>;
}

export interface LearnedSkillVersion {
  rating?: SkillRating;
  revision: string;
  importedAt: string;
  gist: string;
  restoredFrom?: string;
  files: Array<{ path: string; content: string }>;
  usage?: SkillUsage;
}

export interface LearnedSkillHistory {
  current: LearnedSkillVersion;
  previous: LearnedSkillVersion[];
}

export interface SkillFeedback {
  rating: "helpful" | "unhelpful" | "improve";
  reason: string;
}
