/** Actions on a control the action names: click, fill, select, check, press, hover, select text. */
import { type BrowserAction } from '../../protocol/controller.js';
import { centreOf } from '../pointer.js';
import { touchHold, humanDrag } from '../browser/device.js';
import { showAt } from '../browser/present.js';
import { perform } from '../perform.js';
import { type ActionHandlers } from './types.js';

// Viewport boxes of the first and last character of `want` (or of the whole text) inside the element; null if absent.
const TEXT_SPAN = new Function(
  'e',
  'want',
  "var w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);var nodes=[],all='';var n;while((n=w.nextNode())){nodes.push({n:n,at:all.length});all+=n.nodeValue;}var norm=function(s){return s.replace(/\\s+/g,' ')};var target=want?want:all.replace(/^\\s+|\\s+$/g,'');var i=all.indexOf(target);if(i<0){var map=[],flat='';for(var k=0;k<all.length;k++){var ch=/\\s/.test(all[k])?' ':all[k];if(ch===' '&&flat.slice(-1)===' ')continue;map.push(k);flat+=ch;}var j=flat.indexOf(norm(target).trim());if(j<0)return null;i=map[j];var endFlat=j+norm(target).trim().length-1;var end=map[endFlat];}else{var end=i+target.length-1;}while(/\\s/.test(all[end])&&end>i)end--;var at=function(pos){for(var q=nodes.length-1;q>=0;q--)if(nodes[q].at<=pos){var r=document.createRange();r.setStart(nodes[q].n,pos-nodes[q].at);r.setEnd(nodes[q].n,pos-nodes[q].at+1);var b=r.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height};}return null};var a=at(i),b=at(end);if(!a||!b)return null;var er=e.getBoundingClientRect();return {a:a,b:b,el:{x:er.x,y:er.y},length:end-i+1};",
) as (e: Element, want: string | null) => any;

// The element's box and the part of the viewport where it can be seen: its nearest scrolling container clipped to the window.
// Select the first occurrence of `want` (or the whole text) inside the element, as selection handles would.
const SELECT_SPAN = new Function(
  'e',
  'want',
  "var w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);var nodes=[],all='';var n;while((n=w.nextNode())){nodes.push({n:n,at:all.length});all+=n.nodeValue;}var t=want||all.trim();var i=all.indexOf(t);if(i<0)return false;var end=i+t.length;var pos=function(p){for(var q=nodes.length-1;q>=0;q--)if(nodes[q].at<=p)return [nodes[q].n,p-nodes[q].at];return null};var a=pos(i),b=pos(end);if(!a||!b)return false;getSelection().setBaseAndExtent(a[0],a[1],b[0],b[1]);return true;",
) as (e: Element, want: string | null) => boolean;

export const controlsActions = {
  click: async (run, action, el) => {
    await el!.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const count = action.count ?? 1,
      button = action.button ?? 'left',
      mods = action.modifiers ?? [];
    if (count === 1 && button === 'left' && !mods.length) {
      if (run.device.touch) await el!.tap({ timeout: 5000 });
      else await el!.click({ timeout: 5000 });
      return;
    }
    if (run.device.touch) {
      if (mods.length) throw Error('Modifier keys are not available on a touch screen');
      const c = await centreOf(run, el!);
      if (button !== 'left') {
        await touchHold(run.page!, c.x, c.y, 700);
        return;
      }
      for (let i = 0; i < count; i++) {
        await run.page!.touchscreen.tap(c.x, c.y);
        if (i < count - 1) await run.page!.waitForTimeout(110);
      }
      return;
    }
    await el!.click({ timeout: 5000, clickCount: count, button, modifiers: mods });
    return;
  },
  fill_credential: async (run, action, el) => {
    const c = run.secrets.get(action.credential);
    if (!c)
      throw Error(
        'Unknown credential "' +
          action.credential +
          '". Available: ' +
          ([...run.secrets.keys()].join(', ') || 'none'),
      );
    return perform(
      run,
      {
        type: 'fill',
        ref: action.ref,
        text: action.field === 'password' ? c.password : c.username,
      } as BrowserAction,
      el,
    );
  },
  fill: async (run, action, el) => {
    await el!.fill(action.text, { timeout: 5000 });
    // Commit the value the way a person moving on does (change + blur), so pages that recalculate on change/blur see
    // it before anything is read. Autocomplete/search boxes stay focused so their suggestion lists remain open.
    const keepOpen = await el!
      .evaluate((e: any) => {
        const r = e.getAttribute('role');
        return (
          r === 'combobox' ||
          r === 'searchbox' ||
          e.type === 'search' ||
          !!e.getAttribute('aria-autocomplete') ||
          !!e.getAttribute('list') ||
          e.getAttribute('aria-haspopup') === 'listbox' ||
          e.getAttribute('aria-expanded') !== null ||
          e.isContentEditable
        );
      })
      .catch(() => true);
    if (!keepOpen) {
      await el!
        .evaluate((e: any) => {
          e.dispatchEvent(new Event('change', { bubbles: true }));
          e.blur();
        })
        .catch(() => {});
      return { committed: true };
    }
    return { committed: false, reason: 'autocomplete or search field left focused' };
  },
  select: async (run, action, el) => {
    try {
      await el!.selectOption({ label: action.option }, { timeout: 5000 });
    } catch (e) {
      // Option text as displayed may carry invisible formatting (Fluent bidi isolates, NBSP) or differ in case/spacing:
      // match the normalised displayed text and select that exact option by index; otherwise try the value.
      const index = await el!
        .evaluate((n: any, want: string) => {
          const re = /[\u2066-\u2069\u200e\u200f\u200b]/g;
          const w = String(want).replace(re, '').replace(/\s+/g, ' ').trim().toLowerCase();
          const texts = [...n.options].map((x: any) =>
            String(x.label || x.text || '')
              .replace(re, '')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase(),
          );
          let i = texts.indexOf(w);
          if (i < 0) {
            const c = texts
              .map((t: string, k: number) => (t.includes(w) ? k : -1))
              .filter((k: number) => k >= 0);
            if (c.length === 1) i = c[0];
          }
          return i;
        }, action.option)
        .catch(() => -1);
      if (index >= 0) await el!.selectOption({ index }, { timeout: 3000 });
      else
        await el!.selectOption(action.option, { timeout: 3000 }).catch(() => {
          throw e;
        });
    }
    return;
  },
  check: async (run, action, el) => {
    // A label proxying a visually hidden checkbox/radio: click the label only when the control's state differs.
    const proxy = await el!.evaluate((e: any) =>
      e.tagName === 'LABEL' &&
      e.control &&
      (e.control.type === 'checkbox' || e.control.type === 'radio')
        ? { checked: !!e.control.checked }
        : null,
    );
    if (proxy) {
      if (proxy.checked !== action.checked) await el!.click({ timeout: 5000 });
      return;
    }
    await el!.setChecked(action.checked, { timeout: 5000 });
    return;
  },
  press: async (run, action, el) => {
    const key = action.key === 'Space' ? ' ' : action.key.replace(/\+Space$/, '+ ');
    if (el) await el.press(key, { timeout: 5000 });
    else await run.page!.keyboard.press(key);
    return;
  },
  hover: async (run, action, el) => {
    if (run.device.touch)
      throw Error('No hover on a touch screen (' + run.device.name + '): tap the control instead');
    await el!.hover({ timeout: 5000 });
    return;
  },
  select_text: async (run, action, el) => {
    await el!.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const sp: any = await el!.evaluate(TEXT_SPAN as any, action.text ?? null);
    if (!sp)
      throw Error(
        action.text
          ? 'That text is not inside the element: "' + action.text.slice(0, 80) + '"'
          : 'The element has no text to select',
      );
    const b = (await el!.boundingBox())!,
      ox = b.x - sp.el.x,
      oy = b.y - sp.el.y;
    const from = { x: sp.a.x + ox + 1, y: sp.a.y + oy + sp.a.h / 2 },
      to = { x: sp.b.x + ox + sp.b.w - 1, y: sp.b.y + oy + sp.b.h / 2 };
    let via = 'mouse drag';
    if (run.device.touch) {
      // A phone selects with a long press on the first word, then the selection handle is dragged to the last character.
      // Emulated Chromium has no selection handles: after the finger gesture the engine sets the same selection.
      await humanDrag(run.page!, [from, to], true, {
        holdMs: 650,
        dwellMs: 150,
        onStep: run.request.recordVideo ? (q) => showAt(run.page!, q.x, q.y, true) : undefined,
      });
      const got = String(
        await run.page!.evaluate('String(getSelection&&getSelection())').catch(() => ''),
      );
      if (
        got.replace(/\s+/g, ' ').trim() !==
          String(action.text ?? '')
            .replace(/\s+/g, ' ')
            .trim() ||
        !got
      ) {
        await el!.evaluate(SELECT_SPAN as any, action.text ?? null);
        via = 'long press + drag; selection handles set by the engine (emulation has none)';
      } else via = 'long press + drag';
    } else {
      await run.page!.mouse.click(from.x, from.y).catch(() => {});
      await humanDrag(run.page!, [from, to], false, {
        holdMs: 120,
        dwellMs: 150,
        onStep: run.request.recordVideo ? (q) => showAt(run.page!, q.x, q.y, false) : undefined,
      });
    }
    const selected = String(
      await run.page!.evaluate('String(getSelection&&getSelection())').catch(() => ''),
    );
    return {
      gesture: 'select-text',
      via,
      from: run.round(from),
      released: run.round(to),
      selected: selected.slice(0, 300),
      selectedLength: selected.length,
    };
  },
  type_text: async (run, action) => {
    await run.page!.keyboard.type(action.text, { delay: 10 });
    return;
  },
} satisfies Partial<ActionHandlers>;
