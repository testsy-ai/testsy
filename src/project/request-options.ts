/**
 * The engine settings a project or a test may set: the parts of a run's request (src/engine/request.ts) that make sense
 * for a whole project. Plain data, shared by the config and by test options.
 */
export interface RequestOptions {
  /** desktop (default), tablet, mobile, or a viewport. */
  device?:
    | 'desktop'
    | 'tablet'
    | 'mobile'
    | { width: number; height: number; touch?: boolean; mobile?: boolean };
  /** Dollar cap for the model calls of one test (default 0.5) or one explore run (default 1). */
  maxCostUsd?: number;
  /** Model-call cap for one test (default 60) or one explore run (default 200). */
  maxModelCalls?: number;
  /** Sign-in accounts by name; passwords come from QA_CREDENTIALS_FILE, never from the repo. */
  credentials?: { name: string; username: string; site?: string | null }[];
  /** Files a test may upload, by path. */
  uploads?: string[];
  /** `always` shows the model a screenshot on every agent step; `auto` (default) when the page needs it. */
  vision?: 'auto' | 'always' | 'never';
}
