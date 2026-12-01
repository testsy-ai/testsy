/** Carrying out one browser action on the page: pointer, keyboard, navigation, files, dialogs. */
import { type BrowserAction } from '../protocol/controller.js';
import { type ElementHandle } from 'playwright';
import { type ActionHandler, type ActionHandlers, type ActionRun } from './actions/types.js';
import { controlsActions } from './actions/controls.js';
import { pointingActions } from './actions/pointing.js';
import { navigationActions } from './actions/navigation.js';
import { filesActions } from './actions/files.js';
import { touchActions } from './actions/touch.js';

const handlers: ActionHandlers = {
  ...controlsActions,
  ...pointingActions,
  ...navigationActions,
  ...filesActions,
  ...touchActions,
};

/** Carries out one browser action on the page, by the handler for its kind (src/engine/actions/). */
export const perform = (
  run: ActionRun,
  action: BrowserAction,
  el: ElementHandle<Element> | null,
): Promise<any> => (handlers[action.type] as ActionHandler<BrowserAction['type']>)(run, action, el);
