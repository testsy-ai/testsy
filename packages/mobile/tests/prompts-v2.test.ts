// The second-edition prompts (brain/prompts-v2.ts): general, app-free, trimmed like the first, with per-screen guidance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MOBILE_CONTROL_PROMPT_V2,
  MOBILE_VERIFY_PROMPT_V2,
  controlPromptV2For,
  render,
  situationalGuidance,
} from '../src/brain/prompts-v2.js';
import {
  MOBILE_CONTROL_PROMPT,
  MOBILE_PLAN_PROMPT,
  MOBILE_VERIFY_PROMPT,
} from '../src/brain/prompts.js';
import { mobileControlPrompt, promptSet } from '../src/brain/actors.js';
import type { Observation } from '../src/surface.js';

const APP_NAMES =
  /Gesture Lab|Wikipedia|Joplin|Organic|Scrumdinger|Fossify|AnkiDroid|LocalSend|Breezy|Vietnamese|Biểu/;

test('v2 prompts name no app and no phone-language folklore; the plan prompt is shared', () => {
  for (const [n, p] of [
    ['control', MOBILE_CONTROL_PROMPT_V2],
    ['verify', MOBILE_VERIFY_PROMPT_V2],
    ['plan', MOBILE_PLAN_PROMPT],
  ] as const)
    assert.doesNotMatch(p, APP_NAMES, n);
  assert.ok(
    MOBILE_CONTROL_PROMPT_V2.length < MOBILE_CONTROL_PROMPT.length,
    `v2 control ${MOBILE_CONTROL_PROMPT_V2.length} < v1 ${MOBILE_CONTROL_PROMPT.length}`,
  );
  assert.ok(
    MOBILE_VERIFY_PROMPT_V2.length < MOBILE_VERIFY_PROMPT.length,
    `v2 verify ${MOBILE_VERIFY_PROMPT_V2.length} < v1 ${MOBILE_VERIFY_PROMPT.length}`,
  );
  assert.doesNotMatch(MOBILE_CONTROL_PROMPT_V2, /about 5 seconds|~30 s/);
});

test('v2 control prompt keeps the full device-op catalogue and is cut per request and platform like v1', () => {
  for (const op of [
    'tapNotification (',
    'calendar (',
    'recipe (',
    'stylus (',
    'erase (',
    'activate (',
  ])
    assert.ok(MOBILE_CONTROL_PROMPT_V2.includes(op), op);
  const app = controlPromptV2For(
    'On the Gestures tab, double tap the card and verify the counter says 2.',
    [],
    'ios',
  );
  assert.ok(app.length < MOBILE_CONTROL_PROMPT_V2.length - 3000);
  assert.match(app, /activate \(/);
  assert.doesNotMatch(app, /stylus \(/);
  assert.doesNotMatch(app, /airplane \(/);
  assert.match(app, /more ops exist/);
  assert.match(app, /; use device ops when the request is about the phone/);
  const qs = controlPromptV2For(
    'Pull down Quick Settings and turn on Airplane mode',
    [],
    'android',
  );
  assert.match(qs, /airplane \(/);
  assert.match(qs, /quickSettings \(/);
});

test('promptSet picks the edition from QA_PROMPT_SET; mobileControlPrompt follows it', () => {
  assert.equal(promptSet({}), 'v2');
  assert.equal(promptSet({ QA_PROMPT_SET: 'v1' }), 'v1');
  assert.equal(promptSet({ QA_PROMPT_SET: 'x' }), 'v2');
  const before = process.env.QA_PROMPT_SET;
  try {
    delete process.env.QA_PROMPT_SET;
    assert.equal(mobileControlPrompt({ actors: false, role: 'app' }), MOBILE_CONTROL_PROMPT_V2);
    process.env.QA_PROMPT_SET = 'v1';
    assert.equal(mobileControlPrompt({ actors: false, role: 'app' }), MOBILE_CONTROL_PROMPT);
  } finally {
    if (before === undefined) delete process.env.QA_PROMPT_SET;
    else process.env.QA_PROMPT_SET = before;
  }
});

const obs = (children: any[], extra: Partial<Observation> = {}) =>
  ({
    platform: 'ios',
    deviceId: 'd',
    screenKey: 'app/x#a',
    app: { id: 'app', foreground: true },
    viewport: { w: 400, h: 800, scale: 1 },
    keyboardVisible: false,
    capturedAt: 'now',
    tree: {
      ref: 'r0',
      role: 'other',
      bounds: { x: 0, y: 0, w: 400, h: 800 },
      state: {},
      children: children.map((c, i) => ({
        ref: `r${i + 1}`,
        bounds: { x: 0, y: i * 40, w: 400, h: 40 },
        state: {},
        ...c,
      })),
    },
    ...extra,
  }) as unknown as Observation;

test('situationalGuidance: nothing on a plain screen; notes for a system screen, a picker, a slider, a banner, a password field, a close-up', () => {
  assert.equal(situationalGuidance(obs([{ role: 'button', name: 'Add' }]), {}), undefined);
  const out = situationalGuidance(obs([]), {
    outside: 'a system sheet over the app',
    pureVision: true,
  })!;
  assert.match(out, /outside the app under test/);
  assert.match(out, /no element list/);
  assert.match(out, /activate/);
  assert.match(situationalGuidance(obs([{ role: 'picker', name: 'Hour' }]), {})!, /picker/);
  assert.match(situationalGuidance(obs([{ role: 'slider', name: 'Level' }]), {})!, /slide/);
  assert.match(
    situationalGuidance(obs([{ role: 'text', name: 'Notification banner: Order shipped' }]), {})!,
    /tapNotification/,
  );
  assert.match(
    situationalGuidance(obs([{ role: 'securefield', name: 'Password' }]), {})!,
    /typeCredential/,
  );
  assert.match(situationalGuidance(obs([]), { closeUp: true })!, /close-up/);
});

test('shadeDown reads the status bar state', async () => {
  const { shadeDown } = await import('../src/device/android.js');
  assert.equal(await shadeDown(async () => 'mExpandedVisible=true\nmState=SHADE'), true);
  assert.equal(await shadeDown(async () => 'mExpandedVisible=false\nmState=SHADE'), false);
  assert.equal(await shadeDown(async () => ''), false);
});

test('platform split: an iOS controller reads no Android text and an Android controller no iOS text', async () => {
  const { PHONE_BLOCK_SOURCE_V2, recipePromptV2 } = await import('../src/brain/prompts-v2.js');
  const before = process.env.QA_PROMPT_SET;
  delete process.env.QA_PROMPT_SET;
  try {
    const all = [
      'permission',
      'openSettings',
      'recipe',
      'navigate',
      'quickSettings',
      'statusBar',
      'battery',
      'pressKey',
      'perf',
      'accessibilityAudit',
      'liveActivities',
      'addFile',
      'biometric',
      'uninstallApp',
    ];
    const s =
      'Check notifications, permissions, Settings, Quick Settings, the battery, dark mode, files and a widget; rotate; perf; audit';
    const ios =
      controlPromptV2For(s, all, 'ios') +
      render(PHONE_BLOCK_SOURCE_V2, { platform: 'ios' }) +
      recipePromptV2('ios');
    const android =
      controlPromptV2For(s, all, 'android') +
      render(PHONE_BLOCK_SOURCE_V2, { platform: 'android' }) +
      recipePromptV2('android');
    assert.doesNotMatch(
      ios,
      /Android|android\.settings|Quick Settings|notification shade|the shade|fingerprint|TalkBack|back key|Emulator|janky|48 dp|package\b|\{\{/,
    );
    assert.doesNotMatch(
      android,
      /\biOS\b|iPhone|Simulator|Face ID|Notification Center|Control Center|Dynamic Island|Live Activities|Xcode|Instruments|bundle id|Lock Screen|deny tracking|\{\{/,
    );
    assert.match(ios, /iPhone Simulator/);
    assert.match(ios, /Face ID/);
    assert.match(ios, /Notification Center/);
    assert.match(ios, /there is no system back button/);
    assert.match(android, /Android Emulator/);
    assert.match(android, /fingerprint/);
    assert.match(android, /Quick Settings/);
    assert.match(android, /the back key/);
    assert.match(ios, /e\.g\. text "\w+\.ui \w+=(on|Dark)"/);
    assert.match(android, /e\.g\. text "\w+\.ui \w+=(on|Dark)"/);
  } finally {
    if (before !== undefined) process.env.QA_PROMPT_SET = before;
  }
});

test('render: tags by platform and OS version; merged and labelled without a platform or with the split off', () => {
  const t =
    'Open {{ios: Notification Center}}{{android: the shade}}. {{android>=33: Allow the notification prompt.}}{{android<33: Notifications are on by default.}}';
  assert.equal(render(t, { platform: 'ios' }), 'Open Notification Center. ');
  assert.equal(
    render(t, { platform: 'android', osVersion: 34 }),
    'Open the shade. Allow the notification prompt.',
  );
  assert.equal(
    render(t, { platform: 'android', osVersion: 31 }),
    'Open the shade. Notifications are on by default.',
  );
  assert.match(
    render(t, { platform: 'android' }),
    /Allow the notification prompt\. Notifications are on by default\./,
    'version unknown: both kept',
  );
  assert.equal(
    render(t, {}),
    'Open iOS: Notification Center; Android: the shade. Android >=33: Allow the notification prompt.; Android <33: Notifications are on by default.',
  );
  assert.match(
    render(t, { platform: 'ios' }, { QA_PROMPT_PLATFORM_SPLIT: '0' }),
    /iOS: Notification Center; Android: the shade/,
  );
});

test('form split: an iPhone controller reads no tablet text, an iPad or Android tablet controller no phone text', () => {
  const before = process.env.QA_PROMPT_SET;
  delete process.env.QA_PROMPT_SET;
  try {
    const s =
      'Turn on notifications in Settings, open the Lists tab and verify the first item; check the calendar';
    const run = (platform: 'ios' | 'android', form: 'phone' | 'tablet', osVersion: number) =>
      mobileControlPrompt({
        actors: false,
        role: 'app',
        platform,
        phone: true,
        scenario: s,
        osVersion,
        form,
      });
    const iphone = run('ios', 'phone', 18),
      ipad = run('ios', 'tablet', 18),
      ipad17 = run('ios', 'tablet', 17),
      atab = run('android', 'tablet', 35),
      aphone = run('android', 'phone', 35);
    for (const [n, p] of [
      ['iphone', iphone],
      ['android phone', aphone],
    ] as const)
      assert.doesNotMatch(p, /iPad|tablet|Tablet|sidebar|split view|popover|\{\{/, n);
    assert.match(iphone, /on an iPhone Simulator/);
    assert.match(
      iphone,
      /Phone actions: back \(the page's own back button at its top left when it has one, else a swipe from the left edge/,
    );
    assert.match(iphone, /device acts on the phone itself/);
    assert.match(iphone, /Today on the phone/);
    assert.match(ipad, /on an iPad Simulator/);
    assert.match(ipad, /Tablet actions: back/);
    assert.match(ipad, /in a split view it goes back in the right-hand page only/);
    assert.match(ipad, /Tablet layout: the screen is wide/);
    assert.match(ipad, /popovers/);
    assert.match(ipad, /hide-keyboard key/);
    assert.match(ipad, /Tabs often sit at the top/);
    assert.match(ipad, /device acts on the tablet itself/);
    assert.match(ipad, /use device ops when the request is about the tablet/);
    assert.match(ipad, /RECIPES on this tablet/);
    assert.match(
      ipad,
      /\nthe tablet: parts of this request happen outside the app, on the same tablet/,
    );
    assert.match(ipad, /Today on the tablet/);
    assert.doesNotMatch(
      ipad,
      /iPhone|Android|\bphone's\b|Phone actions|on the phone|this phone|\{\{/,
    );
    assert.doesNotMatch(
      ipad17,
      /Tabs often sit at the top/,
      'iPadOS 17 keeps its tab bar at the bottom',
    );
    assert.match(ipad17, /Tablet layout/);
    assert.match(atab, /on an Android tablet Emulator/);
    assert.match(atab, /a rail or a drawer on the left/);
    assert.match(atab, /the back key — in a split view/);
    assert.doesNotMatch(atab, /\biOS\b|iPhone|iPad|popover|hide-keyboard|Phone actions|\{\{/);
    assert.equal(run('ios', 'tablet', 18), ipad, 'the same prompt every turn (prefix cache)');
  } finally {
    if (before !== undefined) process.env.QA_PROMPT_SET = before;
  }
});

test('render: form tags, the device noun, and both kept, labelled, when the form is unknown or the form split is off', () => {
  const t =
    'On the {{device}}: {{phone: tabs at the bottom}}{{tablet: a sidebar}}{{ios tablet>=18: tabs at the top}}. {{Device}} done.';
  assert.equal(
    render(t, { platform: 'ios', form: 'phone' }),
    'On the phone: tabs at the bottom. Phone done.',
  );
  assert.equal(
    render(t, { platform: 'ios', form: 'tablet', osVersion: 18 }),
    'On the tablet: a sidebar tabs at the top. Tablet done.',
  );
  assert.equal(
    render(t, { platform: 'ios', form: 'tablet', osVersion: 17 }),
    'On the tablet: a sidebar. Tablet done.',
  );
  assert.equal(
    render(t, { platform: 'android', form: 'tablet' }),
    'On the tablet: a sidebar. Tablet done.',
  );
  assert.equal(
    render(t, { platform: 'ios' }),
    'On the phone: on a phone: tabs at the bottom; on a tablet: a sidebar; on a tablet: tabs at the top. Phone done.',
  );
  assert.match(
    render(t, { platform: 'ios', form: 'tablet' }, { QA_PROMPT_FORM_SPLIT: '0' }),
    /on a phone: tabs at the bottom; on a tablet: a sidebar/,
  );
  assert.equal(
    render('a {{tablet: b}}\nc', { form: 'phone' }),
    'a\nc',
    'a dropped tag leaves no trailing space',
  );
});

test('deviceFormOf and osVersionOf read the run and the device', async () => {
  const { deviceFormOf, osVersionOf } = await import('../src/brain/actors.js');
  const d = (platform: 'ios' | 'android', name: string, w: number, h: number, scale: number) => ({
    platform,
    name,
    viewport: { w, h, scale },
  });
  assert.equal(deviceFormOf(d('ios', 'iPhone 16 · iOS-18-5', 402, 874, 3)), 'phone');
  assert.equal(
    deviceFormOf(d('ios', 'iPad Air 11-inch (M2) · iOS-18-5 · iPad', 820, 1180, 2)),
    'tablet',
  );
  assert.equal(deviceFormOf(d('ios', 'iPad mini · iOS-17-5', 744, 1133, 2)), 'tablet');
  assert.equal(deviceFormOf(d('android', 'Pixel 9 · API 35', 1080, 2424, 2.625)), 'phone');
  assert.equal(deviceFormOf(d('android', 'Pixel Tablet · API 35', 2560, 1600, 2)), 'tablet');
  assert.equal(deviceFormOf(null, 'tablet'), 'tablet');
  assert.equal(deviceFormOf(null), 'phone');
  assert.equal(osVersionOf('iPhone 16 · iOS-18-5'), 18);
  assert.equal(osVersionOf('Pixel · API 35 · tablet'), 35);
  assert.equal(osVersionOf('unavailable'), undefined);
});

test('qf1101 lessons in the control prompt and the Settings note', () => {
  const before = process.env.QA_PROMPT_SET;
  delete process.env.QA_PROMPT_SET;
  try {
    const s =
      'Open List, pull it down to refresh, then turn off notifications for the app in Settings';
    const ios = mobileControlPrompt({
      actors: false,
      role: 'app',
      platform: 'ios',
      phone: true,
      scenario: s,
      osVersion: 26,
      form: 'phone',
    });
    const android = mobileControlPrompt({
      actors: false,
      role: 'app',
      platform: 'android',
      phone: true,
      scenario: s,
      osVersion: 35,
      form: 'phone',
    });
    for (const p of [ios, android]) {
      assert.match(p, /With no screenshot attached this turn, answer look first/);
      assert.match(p, /tapBox \(box = the target's bounding box in pixels of the attached image/);
      assert.match(p, /never guess a place/);
      assert.match(p, /drag \(always a start — ref or cell — and an end/);
      assert.match(p, /allowing means the full grant/);
      assert.match(p, /Do every step the request names/);
      assert.match(p, /never go past the requested number/);
      assert.match(p, /Pull to refresh is a drag with hold=false/);
    }
    assert.match(ios, /"◀ <that app>" link at the very top left/);
    assert.doesNotMatch(android, /◀/);
  } finally {
    if (before !== undefined) process.env.QA_PROMPT_SET = before;
  }
  const settings = { ...obs([{ role: 'button', name: 'Allow Notifications' }]) } as any;
  settings.tree.name = 'Settings';
  assert.match(
    situationalGuidance(settings, { outside: 'another app', platform: 'ios' })!,
    /toggle\.ui label=<its row label>; to=on\|off/,
  );
  assert.doesNotMatch(
    situationalGuidance(obs([]), { outside: 'another app', platform: 'ios' })!,
    /toggle\.ui/,
  );
  assert.doesNotMatch(
    situationalGuidance(settings, { outside: 'another app', platform: 'android' })!,
    /toggle\.ui/,
  );
  assert.equal(
    situationalGuidance(settings, {}),
    undefined,
    'the app under test named Settings is not the Settings app',
  );
});
