import { test } from 'node:test';
import assert from 'node:assert/strict';
import { surfaceName } from '../src/brain/layers.js';
test('a sheet / dialog is a word of the class or id, not a substring ("spreadsheet")', () => {
  for (const c of [
    'BottomSheetDialog',
    'com.google.android.material.bottomsheet.BottomSheetDialog',
    'AlertDialog',
    'ModalBottomSheet',
    'android.widget.PopupWindow$PopupDecorView',
  ])
    assert.equal(surfaceName(c, ''), true, c);
  assert.equal(surfaceName('SpreadsheetView', ''), false);
  for (const i of [
    'design_bottom_sheet',
    'bottomSheet',
    'dialog_root',
    'com.app:id/sheet',
    'drawer_layout',
    'qa-system-sheet',
  ])
    assert.equal(surfaceName('', i), true, i);
  assert.equal(surfaceName('', 'spreadsheet_view'), false);
});
