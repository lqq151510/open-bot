export interface TrialCase {
  input: string;
  check: "contains" | "excludes" | "maxLines" | "manual";
  expected: string;
}

export interface TrialOutput {
  text: string;
  verdict: "pass" | "fail" | "manual";
}

export interface TrialRow {
  candidate: TrialOutput;
  baseline?: TrialOutput;
}

export interface TrialReport {
  at: number;
  candidate: string;
  baseline?: string;
  automatic: boolean;
  repair?: boolean;
  failed: boolean;
  results: Array<{ check: TrialCase["check"]; candidate: TrialOutput["verdict"]; baseline?: TrialOutput["verdict"] }>;
}

export interface TrialLibrary {
  etag: string;
  cases: TrialCase[];
  automatic: boolean;
  repair?: boolean;
  reports: TrialReport[];
}
