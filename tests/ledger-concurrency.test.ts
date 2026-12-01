import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/model/ledger.js';

test('opt-in concurrent ledger: several in-flight calls, caps still count every reservation, unknown still pauses, default stays single-flight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-ledger-conc-'));
  try {
    const file = join(dir, 'ledger.json');
    const conc = new Ledger(file, 1, { maxInFlight: 3, lockWaitMs: 2000 }),
      single = new Ledger(file, 1);
    const a = conc.reserve('r1', 'm', 'p', 0.2, 1, 10),
      b = conc.reserve('r2', 'm', 'p', 0.2, 1, 10),
      c = conc.reserve('r3', 'm', 'p', 0.2, 1, 10);
    assert.throws(
      () => conc.reserve('r4', 'm', 'p', 0.1, 1, 10),
      /in-flight/,
      'max in flight reached',
    );
    assert.throws(
      () => single.reserve('v10', 'm', 'p', 0.01, 1, 10),
      /in-flight/,
      'a single-flight caller still refuses while anything is pending',
    );
    conc.update(a, { state: 'settled', costUsd: 0.1 });
    assert.throws(
      () => conc.reserve('r4', 'm', 'p', 0.65, 1, 10),
      /budget/,
      'pending reservations count in full against the total cap',
    );
    const d = conc.reserve('r4', 'm', 'p', 0.3, 1, 10);
    conc.update(b, { state: 'unknown' });
    assert.throws(
      () => conc.reserve('r5', 'm', 'p', 0.01, 1, 10),
      /Unresolved/,
      'an unknown charge pauses everything',
    );
    conc.update(b, { state: 'settled', costUsd: 0.05 });
    conc.update(c, { state: 'settled', costUsd: 0.05 });
    conc.update(d, { state: 'settled', costUsd: 0.05 });
    assert.ok(
      single.reserve('v10', 'm', 'p', 0.01, 1, 10),
      'single-flight works again once nothing is pending',
    );
    assert.throws(() => new Ledger(file, 1, { maxInFlight: 20 }), /concurrency/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
