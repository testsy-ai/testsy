/**
 * What a device engine (the mobile package, @testsy-ai/mobile) shares with the web engine, as one entry point
 * (`@testsy-ai/testsy/engine-kit`): run credentials, service agents, the report model and page, secret redaction, and
 * the model client. A device engine gets its model through `deviceModel`, so the model a run uses is chosen the same way
 * as for a web run (--model, TESTSY_MODEL, the config, QA_MODEL; docs/models.md).
 */
import { runModel } from './model/run-model.js';
import { chooseModel, modelFor, type ModelSpec } from './model/select.js';

export { loadCredentials } from './services/credentials.js';
export { ServiceClient, loadServiceCatalog, serviceSource } from './services/client.js';
export {
  QA_REPORT_SCHEMA,
  isReportFile,
  verdictOf,
  type ReportLogs,
  type EvidenceRef,
  type PctBox,
  type QaReport,
  type ReportCapture,
  type ReportRequirement,
  type ReportStep,
  type Shot,
  type Verdict,
} from './report/model.js';
export { hasRegisteredSecrets, openAIRedact, registerSecret } from './common/redact.js';
export { renderQaReportHtml } from './report/html.js';
export { withActorLanes } from './report/report.js';
export { runModel, budgetPreflight, accountingMode } from './model/run-model.js';
export { chooseModel, modelFor, type ModelChoice, type ModelSpec } from './model/select.js';

/**
 * The model client of one device run: the built-in client (the default model, with its usage ledger and receipts in
 * `out`) or the client of the model the settings name, with the run's dollar cap where the model's prices are known.
 */
export function deviceModel(
  out: string,
  runId: string,
  cap: number,
  calls: number,
  signal: AbortSignal,
  spec: ModelSpec = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  const chosen = modelFor(chooseModel(spec, env), env, { signal, capUsd: cap });
  return chosen ?? runModel(out, runId, cap, calls, signal);
}

// The test-file layer a device package builds its `test` on: the shared registry (its tests marked for its runner), the
// exact checks, the replay cache, results and their classes, trace.md.
export { testFor, type TestCase, type TestOptions } from './project/registry.js';
export { expect, ExpectError, setExpectTimeout, type Expect } from './project/expect.js';
export {
  StepCache,
  instantiate,
  templatize,
  type CacheEntry,
  type CacheMode,
} from './project/cache.js';
export { runWithChecks, checkPassed } from './project/checks.js';
export { traceMarkdown } from './project/trace.js';
export { AgentError, type StepLog } from './project/agent-error.js';
export {
  accountOf,
  issuedAccounts,
  classify,
  credentialFor,
  DEVICE_RUNNER,
  type DeviceRunner,
  type ExitClass,
  type Status,
  type TestResult,
} from './project/outcome.js';
export type { ResolvedConfig, MobileApp } from './project/config.js';
