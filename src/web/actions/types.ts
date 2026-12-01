/** The contract every browser action is written against. To add an action: add it to the action schema, then add its handler to the family file it belongs in. */
import { type BrowserAction } from '../../protocol/controller.js';
import { type ElementHandle } from 'playwright';
import {
  type RunBasics,
  type RunFiles,
  type LoopState,
  type RunEnvironment,
} from '../../engine/context.js';
import { type BrowserSession } from '../browser-state.js';

export type ActionRun = RunBasics & BrowserSession & RunFiles & LoopState & RunEnvironment;

/** Carries out one kind of browser action. `el` is the element the action names, when it names one. */
export type ActionHandler<K extends BrowserAction['type']> = (
  run: ActionRun,
  action: Extract<BrowserAction, { type: K }>,
  el: ElementHandle<Element> | null,
) => Promise<any>;

/** One handler for every action kind the controller may ask for; a kind without one does not compile. */
export type ActionHandlers = { [K in BrowserAction['type']]: ActionHandler<K> };
