// gate-1029a expo/rn android-device: "Photo: none" captured for "verify Camera photo: captured" (that line below the fold).
import test from 'node:test';
import assert from 'node:assert/strict';
import { offScreenLabel, quotedLabels } from '../src/brain/observe.js';

test('quotedLabels: the labels a quote names before a colon', () => {
  assert.deepEqual(quotedLabels('verify Camera photo: captured'), ['Camera photo']);
  assert.deepEqual(
    quotedLabels('Verify the header shows Rows: 99, Deleted: Item 3 and Refreshed: 1'),
    ['Rows', 'Deleted', 'Refreshed'],
  );
  assert.deepEqual(quotedLabels('Verify Total: 30'), ['Total']);
  assert.deepEqual(
    quotedLabels('check the time reads 10:30 and the details say You opened Item 75'),
    [],
  );
});

test('offScreenLabel: another readout captured while the named one is not on the screen', () => {
  const tree = ['Pick a photo', 'Photo: none', 'Photo size: none', 'Take a photo'];
  assert.equal(
    offScreenLabel('verify Camera photo: captured', ['Photo: none'], tree),
    'Camera photo',
  );
  assert.equal(
    offScreenLabel(
      'verify Camera photo: captured',
      ['Camera photo: captured'],
      [...tree, 'Camera photo: captured'],
    ),
    undefined,
  );
  // the label in its own element beside the value (React Native "Battery:" + "15% · unplugged")
  assert.equal(
    offScreenLabel(
      'verify Battery: 15% · unplugged',
      ['15% · unplugged'],
      ['Battery:', '15% · unplugged'],
    ),
    undefined,
  );
  assert.equal(
    offScreenLabel(
      'the header shows Rows: 99, Deleted: Item 3',
      ['Rows: 99 · Deleted: Item 3 · Refreshed: 1'],
      ['Rows: 99 · Deleted: Item 3 · Refreshed: 1'],
    ),
    undefined,
  );
  assert.equal(
    offScreenLabel(
      'verify the app does not show Biometric: unlocked.',
      ['Not recognized'],
      ['Not recognized'],
    ),
    undefined,
  );
  assert.equal(offScreenLabel('verify the toast says Saved', ['Saved'], ['Saved']), undefined);
});

test('quotedLabels: an instruction word before a colon is not a readout label', () => {
  assert.deepEqual(quotedLabels('Check: The app shows that the account is signed in.'), []);
  assert.deepEqual(quotedLabels('Step 2: Verify the header shows Rows: 99'), ['Rows']);
  assert.equal(
    offScreenLabel(
      'Check: The app shows that the account is signed in.',
      ['DEV'],
      ['DEV', 'A+ Home'],
    ),
    undefined,
  );
});
