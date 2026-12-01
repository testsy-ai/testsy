import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { readVisionBoxes, type VisionBox } from '../src/web/browser/box-reader.js';
let browser: Browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser.close();
});
async function fixture(html: string) {
  const version = browser.version();
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`,
  });
  await page.setContent('<style>body{margin:0}*{box-sizing:border-box}</style>' + html);
  return page;
}
async function geometry(p: Page) {
  return p.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scrollX,
    scrollY,
    url: location.href,
  }));
}
async function box(p: Page, s: string, id = 'b'): Promise<VisionBox> {
  return { id, kind: 'capture', bbox: (await p.locator(s).boundingBox())! };
}
const card =
  '<article id="a" style="position:absolute;left:30px;top:30px;width:240px;height:180px;padding:20px"><h2>Record A</h2><span>$16</span></article><article id="b" style="position:absolute;left:280px;top:30px;width:240px;height:180px;padding:20px"><h2>Record B</h2><span>$19</span></article>';
test('bounded ancestor reads the intended record and does not include sibling', async () => {
  const p = await fixture(card);
  try {
    const b = await box(p, '#a');
    b.bbox = { x: 40, y: 40, width: 210, height: 150 };
    const r = await readVisionBoxes(p, [b], await geometry(p));
    const a = r.reads[0];
    assert.equal(a.status, 'matched');
    assert.equal(a.element?.id, 'a');
    assert.match(a.text!, /Record A/);
    assert.doesNotMatch(a.text!, /Record B|19/);
  } finally {
    await p.close();
  }
});
test('live form properties, labels, selection, checkbox/mixed state and privacy are read before clicking', async () => {
  const p = await fixture(
    `<form id="f" style="position:absolute;left:20px;top:20px;width:450px;height:550px;padding:15px"><label>Name<input id="name" value="old"></label><textarea id="notes">old</textarea><label><input id="check" type="checkbox">Enabled</label><select id="select" multiple><option value="a">Alpha</option><option value="b">Beta</option></select><input type="password" value="secret"><input type="hidden" value="hidden-secret"><div role="checkbox" aria-checked="mixed">Custom check</div><div contenteditable="true">Editable</div><button type="button" onclick="window.clicked=true">Next</button></form>`,
  );
  try {
    await p.locator('#name').fill('current');
    await p.locator('#notes').fill('new note');
    await p.locator('#check').check();
    await p.locator('#check').evaluate((e: any) => (e.indeterminate = true));
    await p.locator('#select').selectOption(['a', 'b']);
    const r = await readVisionBoxes(p, [await box(p, '#f')], await geometry(p));
    const a = r.reads[0];
    assert.equal(a.status, 'matched');
    assert.equal(a.controls?.find((c) => c.id === 'name')?.value, 'current');
    assert.equal(a.controls?.find((c) => c.id === 'notes')?.value, 'new note');
    assert.equal(a.controls?.find((c) => c.id === 'check')?.checked, true);
    assert.equal(a.controls?.find((c) => c.id === 'check')?.indeterminate, true);
    assert.equal(a.controls?.find((c) => c.id === 'select')?.selectedOptions.length, 2);
    assert.equal(a.controls?.find((c) => c.role === 'checkbox')?.ariaChecked, 'mixed');
    assert.doesNotMatch(JSON.stringify(a), /secret/);
    assert.equal(await p.evaluate(() => (window as any).clicked), undefined);
  } finally {
    await p.close();
  }
});
test('allows slight overshoot but refuses oversized or multi-record matches', async () => {
  const p = await fixture(card);
  try {
    const a = await box(p, '#a');
    a.bbox.width += 1;
    const span: VisionBox = {
      id: 'span',
      kind: 'capture',
      bbox: { x: 30, y: 30, width: 490, height: 180 },
    };
    const r = await readVisionBoxes(p, [a, span], await geometry(p));
    assert.deepEqual(
      r.reads.map((r) => r.status),
      ['matched', 'no-match'],
    );
    const tooLarge = { ...a, bbox: { ...a.bbox, width: a.bbox.width + 30 } };
    assert.equal(
      (await readVisionBoxes(p, [tooLarge], await geometry(p))).reads[0].status,
      'no-match',
    );
  } finally {
    await p.close();
  }
});
test('partial obstruction rejected; pointer-events:none decoration does not block', async () => {
  const p = await fixture(
    card +
      '<div id="overlay" style="position:absolute;left:30px;top:30px;width:120px;height:180px;background:blue;z-index:9"></div>',
  );
  try {
    const b = await box(p, '#a');
    assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'occluded');
    await p.locator('#overlay').evaluate((e: any) => (e.style.pointerEvents = 'none'));
    assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'matched');
  } finally {
    await p.close();
  }
});
test('open shadow text and live controls are read', async () => {
  const p = await fixture(
    '<div id="host" style="position:absolute;left:20px;top:20px;width:350px;height:250px"></div>',
  );
  try {
    await p.locator('#host').evaluate((e) => {
      e.attachShadow({ mode: 'open' }).innerHTML =
        '<section style="width:100%;height:100%"><h2>Shadow record</h2><input aria-label="Quantity" value="3"></section>';
    });
    const r = await readVisionBoxes(p, [await box(p, '#host')], await geometry(p));
    assert.equal(r.reads[0].status, 'matched');
    assert.match(r.reads[0].text!, /Shadow record/);
    assert.equal(r.reads[0].controls?.[0].value, '3');
  } finally {
    await p.close();
  }
});
test('geometry mismatch and invalid coordinates are explicit, never silently scaled', async () => {
  const p = await fixture(card);
  try {
    const g = await geometry(p),
      b = await box(p, '#a');
    assert.equal((await readVisionBoxes(p, [b], { ...g, width: 1280 })).status, 'stale-screenshot');
    assert.equal(
      (await readVisionBoxes(p, [{ ...b, bbox: { ...b.bbox, x: -1 } }], g)).reads[0].status,
      'invalid-box',
    );
  } finally {
    await p.close();
  }
});
test('canvas and iframe boundaries do not pretend to expose text', async () => {
  const p = await fixture(
    '<canvas id="c" width="200" height="100" style="position:absolute;left:20px;top:20px"></canvas><iframe id="i" style="position:absolute;left:300px;top:20px;width:200px;height:100px" srcdoc="<p>Inner</p>"></iframe>',
  );
  try {
    const r = await readVisionBoxes(p, [await box(p, '#c'), await box(p, '#i')], await geometry(p));
    assert.deepEqual(
      r.reads.map((r) => r.status),
      ['visual-only', 'frame-boundary'],
    );
  } finally {
    await p.close();
  }
});
test('all boxes read without mutation; text/control limits are disclosed', async () => {
  const p = await fixture(card);
  try {
    const r = await readVisionBoxes(
      p,
      [await box(p, '#a'), await box(p, '#b', 'b')],
      await geometry(p),
      { maxTextChars: 5 },
    );
    assert.equal(r.reads.length, 2);
    assert.ok(r.reads.every((r) => r.status === 'matched' && r.truncated));
    assert.equal(await p.locator('article').count(), 2);
  } finally {
    await p.close();
  }
});
test('transparent stretched-link sibling does not hide readable text; opaque overlay still blocks', async () => {
  const p = await fixture(
    `<style>#record{position:absolute;left:30px;top:30px;width:300px;height:300px}#link::after{content:"";position:absolute;inset:0;z-index:2}#price{position:absolute;left:0;top:80px;width:100px;height:40px}</style><article id="record"><a id="link" href="#detail">Record title</a><span id="price">$317</span></article>`,
  );
  try {
    const b = await box(p, '#price');
    const r = await readVisionBoxes(p, [b], await geometry(p));
    assert.equal(r.reads[0].status, 'matched');
    assert.equal(r.reads[0].text, '$317');
    assert.equal(await p.locator('#link').getAttribute('style'), null);
    const overshoot = { ...b, bbox: { ...b.bbox, width: b.bbox.width + 100 } };
    const hints = (await readVisionBoxes(p, [overshoot], await geometry(p))).reads[0];
    assert.equal(hints.status, 'no-match');
    assert.equal((hints.nearby?.[0] as any).element.id, 'price');
    await p.addStyleTag({ content: '#link::after{background:white}' });
    assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'occluded');
  } finally {
    await p.close();
  }
});
test('tolerates small boundary errors in both directions without accepting a large parent', async () => {
  const p = await fixture(
    '<span id="value" style="position:absolute;left:50px;top:50px;width:80px;height:30px">$16</span>',
  );
  try {
    const b = await box(p, '#value');
    for (const bbox of [
      { x: 48, y: 49, width: 84, height: 32 },
      { x: 52, y: 51, width: 76, height: 28 },
    ]) {
      const r = await readVisionBoxes(p, [{ ...b, bbox }], await geometry(p));
      assert.equal(r.reads[0].status, 'matched');
      assert.equal(r.reads[0].text, '$16');
    }
    const r = await readVisionBoxes(
      p,
      [{ ...b, bbox: { x: 55, y: 55, width: 30, height: 10 } }],
      await geometry(p),
    );
    assert.equal(r.reads[0].status, 'no-match');
  } finally {
    await p.close();
  }
});
test('accepts the saved broad-details geometry when excess margin is blank, but rejects neighboring text', async () => {
  const p = await fixture(
    '<div id="details" style="position:absolute;left:72px;top:337.078125px;width:589.609375px;height:191.421875px"><p>First detail</p><p>Second detail</p><p>Third detail</p></div>',
  );
  const b: VisionBox = {
    id: 'details',
    kind: 'capture',
    bbox: { x: 70, y: 337, width: 612, height: 193 },
  };
  try {
    const r = (await readVisionBoxes(p, [b], await geometry(p))).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.matchMethod, 'contained-subtree');
    assert.match(r.text!, /Third detail/);
    await p.evaluate(() => {
      const sibling = document.createElement('span');
      sibling.style.cssText = 'position:absolute;left:665px;top:340px';
      sibling.textContent = 'X';
      document.body.append(sibling);
    });
    assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'no-match');
  } finally {
    await p.close();
  }
});
test('contained subtree accepts substantial blank margin but rejects neighboring controls', async () => {
  for (const axis of ['width', 'height']) {
    const p = await fixture(
      '<div id="target" style="position:absolute;left:60px;top:60px;width:100px;height:100px">Target record</div>',
    );
    try {
      const b: VisionBox = {
        id: 'b',
        kind: 'capture',
        bbox:
          axis === 'width'
            ? { x: 60, y: 40, width: 100, height: 140 }
            : { x: 40, y: 60, width: 140, height: 100 },
      };
      const r = (await readVisionBoxes(p, [b], await geometry(p))).reads[0];
      assert.equal(r.status, 'matched');
      assert.equal(r.matchMethod, 'contained-subtree');
      assert.equal(r.element?.id, 'target');
      await p.evaluate(
        ({ axis }) => {
          const el = document.createElement('button');
          el.textContent = 'Other';
          el.style.cssText =
            axis === 'width'
              ? 'position:absolute;left:65px;top:162px;height:15px'
              : 'position:absolute;left:162px;top:65px;width:15px';
          document.body.append(el);
        },
        { axis },
      );
      assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'no-match');
    } finally {
      await p.close();
    }
  }
});
test('normal region wins even when a smaller child would qualify for axis fallback', async () => {
  const p = await fixture(
    '<div id="parent" style="position:absolute;left:30px;top:30px;width:140px;height:40px"><div id="child" style="width:100px;height:40px">Value</div></div>',
  );
  try {
    const r = (await readVisionBoxes(p, [await box(p, '#parent')], await geometry(p))).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.element?.id, 'parent');
    assert.equal(r.matchMethod, 'contained-subtree');
  } finally {
    await p.close();
  }
});

test('climbs through fitted children and siblings to the last fitted ancestor', async () => {
  const p = await fixture(
    '<section id="outside" style="position:absolute;left:20px;top:20px;width:600px;height:400px"><article id="group" style="width:300px;height:120px"><div id="inner" style="width:300px;height:120px"><span style="display:block;height:40px">Name</span><span style="display:block;height:40px">$16</span><input aria-label="Count" value="2" style="width:100px;height:30px"></div></article><p>Unrelated next record</p></section>',
  );
  try {
    const r = (await readVisionBoxes(p, [await box(p, '#group')], await geometry(p))).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.element?.id, 'group');
    assert.equal(r.matchMethod, 'contained-subtree');
    assert.match(r.text!, /Name/);
    assert.match(r.text!, /\$16/);
    assert.doesNotMatch(r.text!, /Unrelated/);
    assert.equal(r.controls?.[0].value, '2');
  } finally {
    await p.close();
  }
});
test('stops at a fitting child when its parent or sibling extends outside the box', async () => {
  const p = await fixture(
    '<section style="position:absolute;left:20px;top:20px;width:400px;height:240px"><div id="chosen" style="width:200px;height:100px">Chosen text</div><div style="width:400px;height:100px">Other text</div></section>',
  );
  try {
    const r = (await readVisionBoxes(p, [await box(p, '#chosen')], await geometry(p))).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.element?.id, 'chosen');
    assert.equal(r.text, 'Chosen text');
  } finally {
    await p.close();
  }
});
test('overflowing visible children cannot leak through a fitted parent or geometry fallback', async () => {
  const p = await fixture(
    '<div id="parent" style="position:absolute;left:40px;top:40px;width:200px;height:100px"><span>Inside</span><span style="position:absolute;left:0;top:130px">Outside secret record</span></div>',
  );
  try {
    const r = (await readVisionBoxes(p, [await box(p, '#parent')], await geometry(p))).reads[0];
    assert.notEqual(r.status, 'matched');
    assert.equal(r.text, undefined);
  } finally {
    await p.close();
  }
});
test('partial description gives only viewport-valid recovery boxes and succeeds after scroll', async () => {
  const p = await fixture(
    '<div style="height:1400px"></div><section id="details" style="position:absolute;left:72px;top:544px;width:590px;height:298px"><p style="margin:0;height:80px">First detail</p><p style="margin:0;height:80px">Second detail</p><p style="margin:0;height:138px">Third detail</p></section>',
  );
  try {
    const r = (
      await readVisionBoxes(
        p,
        [{ id: 'details', kind: 'capture', bbox: { x: 73, y: 546, width: 587, height: 252 } }],
        await geometry(p),
      )
    ).reads[0];
    assert.equal(r.status, 'no-match');
    const hints = r.nearby as any[];
    assert.ok(hints.some((h) => h.element.id === 'details' && h.requiresScroll && !h.insideBox));
    for (const h of hints)
      if (h.insideBox) {
        assert.ok(h.insideBox.y >= 0);
        assert.ok(h.insideBox.y + h.insideBox.height <= 800);
        assert.ok(h.insideBox.x + h.insideBox.width <= 1000);
      }
    await p.evaluate(() => scrollBy(0, 200));
    const read = (await readVisionBoxes(p, [await box(p, '#details')], await geometry(p))).reads[0];
    assert.equal(read.status, 'matched');
    assert.match(read.text!, /First detail/);
    assert.match(read.text!, /Third detail/);
  } finally {
    await p.close();
  }
});
test('same-sized wrapper cannot include an offscreen descendant', async () => {
  const p = await fixture(
    '<div id="parent" style="position:absolute;left:20px;top:20px;width:250px;height:100px">Visible<div style="position:absolute;top:900px;width:250px;height:100px">Offscreen text</div></div>',
  );
  try {
    const r = (await readVisionBoxes(p, [await box(p, '#parent')], await geometry(p))).reads[0];
    assert.notEqual(r.status, 'matched');
  } finally {
    await p.close();
  }
});

test('screen-reader-only clipped text does not expand price geometry or block blank margins', async () => {
  for (const clip of ['clip:rect(1px,1px,1px,1px)', 'clip-path:inset(50%)']) {
    const p = await fixture(
      `<div id="price" style="position:absolute;left:200px;top:100px;width:65px;height:40px"><span aria-hidden="true" style="display:block;width:65px;height:40px">$317</span><span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap;${clip}">Accessible price description with very wide text</span></div>`,
    );
    try {
      const r = (
        await readVisionBoxes(
          p,
          [{ id: 'price', kind: 'capture', bbox: { x: 198, y: 98, width: 70, height: 44 } }],
          await geometry(p),
        )
      ).reads[0];
      assert.equal(r.status, 'matched');
      assert.equal(r.element?.id, 'price');
      assert.match(r.text!, /\$317/);
    } finally {
      await p.close();
    }
  }
});

test('allows bounded blank paragraph padding when all text fits, but not extra content', async () => {
  const p = await fixture(
    '<p id="description" style="position:absolute;left:72px;top:361px;width:612px;height:120px;margin:0;padding-bottom:24px;font-size:20px;line-height:32px">First line<br>Second line<br>Third line</p>',
  );
  try {
    const b: VisionBox = {
      id: 'description',
      kind: 'capture',
      bbox: { x: 72, y: 367, width: 615, height: 84 },
    };
    const r = (await readVisionBoxes(p, [b], await geometry(p))).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.element?.id, 'description');
    assert.match(r.text!, /Third line/);
    await p.locator('#description').evaluate((e) => {
      e.insertAdjacentHTML(
        'beforeend',
        '<span style="position:absolute;top:104px;left:0">Outside value</span>',
      );
    });
    assert.notEqual((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'matched');
  } finally {
    await p.close();
  }
});

test('allows exactly 150 percent larger DOM area without a hidden pixel expansion cap', async () => {
  for (const [width, height] of [
    [250, 100],
    [100, 250],
  ]) {
    const p = await fixture(
      `<div id="target" style="position:absolute;left:50px;top:50px;width:${width}px;height:${height}px">Target value</div>`,
    );
    try {
      const b: VisionBox = {
        id: 'target',
        kind: 'capture',
        bbox: { x: 50, y: 50, width: 100, height: 100 },
      };
      const r = (await readVisionBoxes(p, [b], await geometry(p))).reads[0];
      assert.equal(r.status, 'matched');
      assert.equal(r.areaRatio, 2.5);
      assert.equal(r.element?.id, 'target');
      assert.equal(
        (await readVisionBoxes(p, [b], await geometry(p), { maxEdgeExpansion: 24 })).reads[0]
          .status,
        'no-match',
      );
      await p
        .locator('#target')
        .evaluate((e: any) => (e.style.width = `${e.getBoundingClientRect().width + 1}px`));
      assert.equal((await readVisionBoxes(p, [b], await geometry(p))).reads[0].status, 'no-match');
    } finally {
      await p.close();
    }
  }
});
test('expanded region exposes its complete source context without inventing a selected value', async () => {
  const p = await fixture(
    '<div id="parent" style="position:absolute;left:50px;top:50px;width:250px;height:100px"><span>Target value</span><span style="position:absolute;left:150px;top:0">Different value</span></div>',
  );
  try {
    const r = (
      await readVisionBoxes(
        p,
        [{ id: 'target', kind: 'capture', bbox: { x: 50, y: 50, width: 100, height: 100 } }],
        await geometry(p),
      )
    ).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.areaRatio, 2.5);
    assert.match(r.text!, /Target value/);
    assert.match(r.text!, /Different value/);
    assert.equal((r as any).value, undefined);
  } finally {
    await p.close();
  }
});

test('expanded record row groups title and metadata siblings within 2.5x area', async () => {
  const p = await fixture(
    '<ul style="margin:0;padding:0"><li id="row" style="position:absolute;left:50px;top:50px;width:800px;height:90px;list-style:none"><div style="position:absolute;left:40px;top:10px;width:550px;height:30px">Record title</div><div style="position:absolute;left:40px;top:50px;width:700px;height:25px">Record #42 · author</div></li></ul>',
  );
  try {
    const r = (
      await readVisionBoxes(
        p,
        [{ id: 'record', kind: 'capture', bbox: { x: 90, y: 60, width: 550, height: 65 } }],
        await geometry(p),
      )
    ).reads[0];
    assert.equal(r.status, 'matched');
    assert.equal(r.element?.id, 'row');
    assert.match(r.text!, /Record title/);
    assert.match(r.text!, /#42/);
    assert.ok(r.areaRatio! <= 2.5);
  } finally {
    await p.close();
  }
});
