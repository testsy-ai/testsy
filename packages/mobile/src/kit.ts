/**
 * What this package shares with the web engine, from `@testsy-ai/testsy/engine-kit`: run credentials, service agents,
 * the report model and page, secret redaction, and the model client. The model is chosen as for a web run (--model,
 * TESTSY_MODEL, QA_MODEL; the default is the built-in client). Runs start from any folder: each keeps its own usage
 * ledger in its output folder.
 */
import {
  accountingMode,
  budgetPreflight,
  deviceModel,
  renderQaReportHtml,
  withActorLanes,
} from '@testsy-ai/testsy/engine-kit';

export {
  loadCredentials,
  ServiceClient,
  loadServiceCatalog,
  serviceSource,
  QA_REPORT_SCHEMA,
  isReportFile,
  verdictOf,
  hasRegisteredSecrets,
  openAIRedact,
  registerSecret,
  type ReportLogs,
  type EvidenceRef,
  type PctBox,
  type QaReport,
  type ReportCapture,
  type ReportRequirement,
  type ReportStep,
  type Shot,
  type Verdict,
  // the test-file layer device tests are built on
  testFor,
  expect,
  ExpectError,
  setExpectTimeout,
  StepCache,
  instantiate,
  templatize,
  runWithChecks,
  checkPassed,
  traceMarkdown,
  AgentError,
  accountOf,
  issuedAccounts,
  classify,
  credentialFor,
  DEVICE_RUNNER,
  type TestCase,
  type TestOptions,
  type Expect,
  type CacheEntry,
  type CacheMode,
  type StepLog,
  type DeviceRunner,
  type ExitClass,
  type Status,
  type TestResult,
  type ResolvedConfig,
  type MobileApp as MobileAppConfig,
} from '@testsy-ai/testsy/engine-kit';

export type KitAsk = (
  prompt: string,
  input: unknown,
  purpose: string,
  images?: { id: string; path: string }[],
) => Promise<unknown>;
export type KitModelHandle = {
  ask: KitAsk;
  usage: () => Record<string, unknown> & {
    calls?: number;
    knownCostUsd?: number;
    costUsd?: number;
    basis?: string;
  };
};
export type KitModelModule = {
  runModel: (
    out: string,
    runId: string,
    cap: number,
    calls: number,
    signal: AbortSignal,
  ) => KitModelHandle;
  budgetPreflight: () => {
    accounting: string;
    exposureUsd?: number;
    capUsd?: number;
    note?: string;
  };
  accountingMode: () => 'shared-ledger' | 'run-only';
};
export type KitReportModule = { renderQaReportHtml: (r: never) => string };
export type KitLanesModule = { withActorLanes: (html: string, r: unknown) => string };

/** Runs start from any folder (no repository root to check). */
export const STANDALONE = true;
export const repoRoot = (): string => process.cwd();

export async function loadModelModule(): Promise<KitModelModule> {
  return {
    runModel: (out, runId, cap, calls, signal) =>
      deviceModel(out, runId, cap, calls, signal) as unknown as KitModelHandle,
    budgetPreflight: budgetPreflight as KitModelModule['budgetPreflight'],
    accountingMode: () => accountingMode(),
  };
}
export async function loadReportModule(): Promise<KitReportModule> {
  return {
    renderQaReportHtml: renderQaReportHtml as unknown as KitReportModule['renderQaReportHtml'],
  };
}
export async function loadLanesModule(): Promise<KitLanesModule | undefined> {
  return { withActorLanes: withActorLanes as unknown as KitLanesModule['withActorLanes'] };
}
