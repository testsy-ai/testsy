// inspectXml: Maestro's inspect_screen as uiautomator dump XML, so the Android accessibility audit can read the screen
// while Maestro's server holds the device's UiAutomation (gate-1028b: "could not read the app's screen" on every variant).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectXml } from '../src/adapters/maestro/tree.js';

test('elements become nodes with the app package, labels, clickable and bounds; children nest', () => {
  const xml = inspectXml(
    {
      elements: [
        {
          b: '[0,0][1080,2400]',
          cls: 'android.widget.FrameLayout',
          c: [
            { b: '[40,300][180,440]', cls: 'android.widget.Button', clickable: true, txt: '♥' },
            { b: '[40,500][95,555]', cls: 'android.view.View', clickable: true },
            {
              b: '[40,600][600,650]',
              cls: 'android.widget.TextView',
              txt: 'Low "contrast" text & more',
            },
          ],
        },
      ],
    },
    'com.example.qalab',
  );
  assert.match(xml, /^<\?xml/);
  assert.equal((xml.match(/package="com\.example\.qalab"/g) ?? []).length, 4);
  assert.match(
    xml,
    /<node text="♥" content-desc="" resource-id="" class="android\.widget\.Button" package="com\.example\.qalab" clickable="true" enabled="true" bounds="\[40,300\]\[180,440\]" \/>/,
  );
  assert.match(xml, /text="Low &quot;contrast&quot; text &amp; more"/);
  assert.match(xml, /<node [^>]*class="android\.widget\.FrameLayout"[^>]*><node /);
});
