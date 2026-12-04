import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'qa-emu-lock-'));
process.env.QA_EMU_LOCK = path.join(dir, 'lock');
const { heavy, lockAbandoned } = await import('../src/device/emu-lock.js');
const { busyShare, BACKGROUND_RESTRICTED } = await import('../src/device/snapshots.js');

test('a lock is taken over only when its holder is gone or it is older than 3 minutes', () => {
  const now = 1_000_000;
  assert.equal(
    lockAbandoned({ pid: 1, at: now - 5_000, what: 'x' }, 5_000, now, () => true),
    false,
  );
  assert.equal(
    lockAbandoned({ pid: 1, at: now - 5_000, what: 'x' }, 5_000, now, () => false),
    true,
  );
  assert.equal(
    lockAbandoned({ pid: 1, at: now - 200_000, what: 'x' }, 200_000, now, () => true),
    true,
  );
  assert.equal(
    lockAbandoned(null, 2_000, now, () => true),
    false,
  ); // owner file not written yet
  assert.equal(
    lockAbandoned(null, 20_000, now, () => true),
    true,
  );
});

test('heavy work holds the lock, nests, and releases it', async () => {
  let inside = false;
  await heavy('outer', async () => {
    assert.ok(existsSync(process.env.QA_EMU_LOCK!));
    await heavy('inner', async () => {
      inside = true;
    });
    assert.ok(
      existsSync(process.env.QA_EMU_LOCK!),
      'the inner call must not release the outer hold',
    );
  });
  assert.ok(inside);
  assert.ok(!existsSync(process.env.QA_EMU_LOCK!));
  await assert.rejects(
    heavy('failing', async () => {
      throw new Error('boom');
    }),
  );
  assert.ok(!existsSync(process.env.QA_EMU_LOCK!), 'released after a failure too');
});

test('guest busy share from two /proc/stat cpu lines', () => {
  // user nice system idle iowait irq softirq
  assert.ok(
    Math.abs(busyShare([100, 0, 50, 800, 50, 0, 0], [150, 0, 100, 1700, 50, 0, 0])! - 0.1) < 1e-9,
  );
  assert.equal(busyShare([0, 0, 0, 0, 0], [0, 0, 0, 0, 0]), null);
});

test('core apps are never background-restricted', () => {
  for (const keep of [
    'com.google.android.gms',
    'com.android.vending',
    'com.android.chrome',
    'com.google.android.webview',
    'com.google.android.inputmethod.latin',
    'com.android.systemui',
    'com.google.android.dialer',
    'com.google.android.contacts',
    'com.google.android.documentsui',
  ])
    assert.ok(!BACKGROUND_RESTRICTED.includes(keep), keep);
});
