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
