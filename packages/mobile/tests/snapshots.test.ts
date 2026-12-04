import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTag, cleanTag, parseList } from '../src/device/snapshots.js';

test('snapshot list output is parsed oldest first', () => {
  const out = `List of snapshots present on all disks:\r\nID        TAG                 VM SIZE                DATE       VM CLOCK\r\n--        qa-build-58ac3bdca480-r      69M 2026-10-13 15:32:28   00:00:53.080\r\n--        qa-clean-r                   68M 2026-10-13 15:32:22   00:00:49.166\r\nOK\r\n`;
  assert.deepEqual(parseList(out), [
    { tag: 'qa-clean-r', date: '2026-10-13 15:32:22' },
    { tag: 'qa-build-58ac3bdca480-r', date: '2026-10-13 15:32:28' },
  ]);
  assert.deepEqual(parseList('OK\n'), []);
});

test('relay and direct pool snapshots never share a tag', () => {
  assert.notEqual(cleanTag('-r'), cleanTag(''));
  assert.equal(buildTag('58ac3bdca480', '-r'), 'qa-build-58ac3bdca480-r');
  assert.equal(buildTag('58ac3bdca480', ''), 'qa-build-58ac3bdca480');
});
