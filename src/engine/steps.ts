/**
 * What the control loop does with the controller's next step. Each stage, in this order, looks at the step; the first
 * that ends the turn says whether the loop goes on to the next turn ('continue') or stops ('break'). A new kind of step
 * is a new stage in this list, and the loop itself does not change.
 */
import { type RunContext, type TurnContext, type Flow } from './context.js';
import {
  stepScreenshot,
  stepFind,
  stepProbe,
  stepCaptureVisual,
  stepCapture,
} from './steps-read.js';
import { refuseNavigationWhenDone } from './turn-guards.js';
import { stepService, stepAct, stepBatch } from './steps-act.js';
import { stepStop, stepStopBlocked, stepHandoff, stepNextActor, stepFinish } from './steps-end.js';

export type Stage = (run: RunContext, turn: TurnContext) => Flow | Promise<Flow>;

export const STEP_STAGES: readonly Stage[] = [
  stepScreenshot,
  stepFind,
  stepProbe,
  refuseNavigationWhenDone,
  stepService,
  stepStop,
  stepStopBlocked,
  stepHandoff,
  stepNextActor,
  stepFinish,
  stepCaptureVisual,
  stepCapture,
  stepAct,
  stepBatch,
];

export const runStepStages = async (run: RunContext, turn: TurnContext): Promise<Flow> => {
  for (const stage of STEP_STAGES) {
    const flow = await stage(run, turn);
    if (flow) return flow;
  }
};
