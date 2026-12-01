/** Bringing a target into view before acting on it or reading it, as a person would. */
import type { Page, ElementHandle, BrowserContext } from 'playwright';

/** Look before you act, like a person: before an element action or a capture, the target is brought into view with a
 * visible smooth scroll, and the engine checks that nothing covers it. A sticky header/footer is scrolled away from; a
 * dialog, banner or drawer is closed through its own close/dismiss/reject control (or Escape) under the owner's overlay
 * policy; anything else is reported, never clicked through. Runs without model calls. */
export type Presented = {
  visible: boolean;
  clear: boolean;
  scrolled: boolean;
  closed: string[];
  coveredBy?: string;
  point?: { x: number; y: number };
  rect?: { x: number; y: number; width: number; height: number };
};

// Acknowledge/close/reject choices the engine may press to get an overlay out of the way (owner policy 2026-10-07).
const CLOSE =
  /^(close|close( this)? (\w+ ?){1,2}|dismiss|x|×|✕|✖|no,? thanks|no thank you|not now|maybe later|skip|got it|ok|okay|continue|i understand|understood|reject( all)?|decline( all)?|only necessary|necessary only|(use|allow) (only )?necessary( cookies)?( only)?|reject (all )?(non-essential|optional) cookies)$/i;
const FORBIDDEN =
  /sign ?in|log ?in|register|sign ?up|subscribe|accept|allow all|agree|buy|purchase|pay|checkout|join|create (an )?account|download|install|start (free )?trial/i;
const ACK = /^(got it|ok|okay|continue|i understand|understood)$/i;

/** Geometry + hit test of the element a user would actually see/click (a visually hidden input is shown by its label). */
const PROBE = `(e)=>{
 // Work in the element's own document (an element inside a same-origin iframe has its own viewport) and report
 // geometry in top-level viewport coordinates.
 const D=e.ownerDocument,W=D.defaultView,IW=W.innerWidth,IH=W.innerHeight,GCS=(n)=>n.ownerDocument.defaultView.getComputedStyle(n);
 let ox=0,oy=0,w=W,outer=null;while(w.frameElement){const f=w.frameElement;const fr=f.getBoundingClientRect();ox+=fr.left+f.clientLeft;oy+=fr.top+f.clientTop;outer=f;w=f.ownerDocument.defaultView;}
 const TW=w,TD=w.document;
 const vis=(n)=>{const r=n.getBoundingClientRect();const cs=GCS(n);return r.width>=4&&r.height>=4&&cs.visibility!=='hidden'&&cs.display!=='none'&&Number(cs.opacity)>0.05;};
 let t=e;if(!vis(t)){const l=(t.labels&&t.labels[0])||t.closest('label');if(l&&vis(l))t=l;else return {skip:true};}
 const r=t.getBoundingClientRect();
 const g={x:Math.round(r.x+ox),y:Math.round(r.y+oy),width:Math.round(r.width),height:Math.round(r.height)};
 const point={x:Math.round(g.x+g.width/2),y:Math.round(g.y+g.height/2)};
 const inView=r.top>=0&&r.left>=0&&r.bottom<=IH&&r.right<=IW&&g.y>=0&&g.x>=0&&g.y+g.height<=TW.innerHeight&&g.x+g.width<=TW.innerWidth;
 const pts=[[r.x+r.width/2,r.y+r.height/2],[r.x+Math.min(6,r.width/4),r.y+r.height/2],[r.x+r.width-Math.min(6,r.width/4),r.y+r.height/2]];
 let clear=false,hit=null,hd=D,hw=W;
 for(const [x,y] of pts){if(x<0||y<0||x>=IW||y>=IH)continue;let h=D.elementFromPoint(x,y);while(h&&h.shadowRoot){const c=h.shadowRoot.elementFromPoint(x,y);if(!c||c===h)break;h=c;}
  const lab=h&&h.closest?h.closest('label'):null;
  if(h&&(h===t||t.contains(h)||h.contains(t)||h===e||e.contains(h)||(lab&&(lab.control===e||lab.contains(e))))){clear=true;break;}if(!hit)hit=h;}
 // Every probe point outside the viewport: not covered, just not on screen (the caller scrolls).
 if(!clear&&!hit&&!pts.some(([x,y])=>x>=0&&y>=0&&x<IW&&y<IH))return {skip:false,inView:false,offscreen:true,clear:false,cover:null,point,rect:g};
 // Inside an iframe: the iframe itself must be on top at that point of the page.
 if(clear&&outer&&point.x>=0&&point.y>=0&&point.x<TW.innerWidth&&point.y<TW.innerHeight){const th=TD.elementFromPoint(point.x,point.y);if(th&&th!==outer&&!outer.contains(th)&&!th.contains(outer)){clear=false;hit=th;hd=TD;hw=TW;}}
 let cover=null;
 if(!clear&&hit){
  let n=hit,root=null;
  while(n&&n!==hd.body&&n!==hd.documentElement){const cs=GCS(n);const role=n.getAttribute('role');
   if(role==='dialog'||role==='alertdialog'||n.getAttribute('aria-modal')==='true'||n.tagName==='DIALOG'||cs.position==='fixed'||cs.position==='sticky'){root=n;}
   n=n.parentElement;}
  root=root||hit;
  // The target lives inside that layer (a drawer's own option, a styled radio under its custom box): nothing covers it
  // from the outside, so nothing may be closed; the browser's own checks decide.
  if(root.contains(e)||root.contains(t)||(outer&&root.contains(outer)))return {skip:false,inView,clear:true,cover:null,inside:true,point,rect:g};
  const rr=root.getBoundingClientRect(),cs=GCS(root),role=root.getAttribute('role')||'';
  const edge=(rr.top<=2||rr.bottom>=hw.innerHeight-2)&&rr.height<hw.innerHeight*0.35&&!/dialog/.test(role)&&root.getAttribute('aria-modal')!=='true'&&root.tagName!=='DIALOG';
  const label=(root.getAttribute('aria-label')||(root.innerText||'').replace(/\\s+/g,' ').trim()).slice(0,80);
  const hr=hit.getBoundingClientRect();const big=hr.width*hr.height>=r.width*r.height*0.8;
  cover={kind:edge&&(cs.position==='fixed'||cs.position==='sticky')?'sticky-edge':(cs.position==='fixed'||/dialog/.test(role)||root.getAttribute('aria-modal')==='true'||root.tagName==='DIALOG')?'overlay':big?'blocker':'element',
   tag:root.tagName.toLowerCase(),role,label,top:rr.top,bottom:rr.bottom,height:rr.height,topLevel:hd!==D,viewport:rr.width>=hw.innerWidth*0.8&&rr.height>=hw.innerHeight*0.8};
  root.setAttribute('data-qa-cover','1');
 }
 return {skip:false,inView,clear,cover,point,rect:g};
}`;

const probeFn = new Function('e', 'return (' + PROBE + ')(e)') as (e: Element) => any;
async function probe(el: ElementHandle<Element>) {
  return (await el.evaluate(probeFn).catch(() => null)) as any;
}

// A visible scroll the engine animates itself (timer steps, not the browser's smooth scrolling, which some headless
// builds skip). Window scrolling glides; content inside its own scroll container is brought in directly.
const GLIDE = `async (dy)=>{const se=document.scrollingElement||document.documentElement;const y0=se.scrollTop,x0=se.scrollLeft;
 const max=se.scrollHeight-innerHeight;const y1=Math.max(0,Math.min(max,y0+dy));const n=14;
 for(let i=1;i<=n;i++){const t=i/n,ease=t<.5?2*t*t:1-Math.pow(-2*t+2,2)/2;window.scrollTo(x0,y0+(y1-y0)*ease);await new Promise(r=>setTimeout(r,22));}
 return Math.abs(se.scrollTop-y0);}`;
export async function glide(page: Page, dy: number) {
  return (await page.evaluate(`(${GLIDE})(${Math.round(dy)})`).catch(() => 0)) as number;
}

export async function smoothCentre(page: Page, el: ElementHandle<Element>) {
  // Top-level geometry (Playwright reports iframe content in page coordinates), so the page glides by the right amount.
  const b = await el.boundingBox().catch(() => null);
  const vh = page.viewportSize()?.height ?? 800;
  const dy = b ? b.y + b.height / 2 - vh / 2 : 0;
  if (Math.abs(dy) > 2) await glide(page, dy);
  // Still not comfortably on screen (inside its own scroll container, or the page cannot scroll that far): land it.
  await el.evaluate(landFn).catch(() => {});
}
const landFn = new Function(
  'e',
  "var W=e.ownerDocument.defaultView;var r=e.getBoundingClientRect();var t=(r.width>=4&&r.height>=4)?e:((e.labels&&e.labels[0])||e.closest('label')||e);var q=t.getBoundingClientRect();if(q.top<W.innerHeight*0.08||q.bottom>W.innerHeight*0.92||q.left<0||q.right>W.innerWidth)t.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});",
) as (e: Element) => void;

/** Close the covering overlay through its own control; returns the label pressed, or null. */
async function closeCover(page: Page): Promise<string | null> {
  // The covering layer may sit in the page or inside a same-origin iframe: look in every frame.
  let frame: any = null,
    choice: { form: boolean; buttons: { i: number; label: string }[] } | null = null;
  for (const f of page.frames()) {
    choice = (await f
      .evaluate(
        `(()=>{const root=document.querySelector('[data-qa-cover]');if(!root)return null;
  const cands=[...root.querySelectorAll('button,a,[role=button],input[type=button],input[type=submit]')].filter(b=>{const r=b.getBoundingClientRect();return r.width>0&&r.height>0;});
  const label=b=>((b.getAttribute('aria-label')||b.getAttribute('title')||b.innerText||b.value||'')+'').replace(/\\s+/g,' ').trim();
  const form=!!root.querySelector('input:not([type=hidden]),select,textarea,[role=radio],[role=checkbox],[role=combobox],[role=listbox]');
  return {form,buttons:cands.map((b,i)=>{b.setAttribute('data-qa-cover-btn',String(i));return {i,label:label(b)};})};})()`,
      )
      .catch(() => null)) as { form: boolean; buttons: { i: number; label: string }[] } | null;
    if (choice) {
      frame = f;
      break;
    }
  }
  if (!choice || !frame) return null;
  const labels = choice.buttons.map((c) => c.label);
  const allowed = choice.buttons.filter((c) => CLOSE.test(c.label) && !FORBIDDEN.test(c.label));
  // An acknowledge-only button (OK/Continue/Got it) is pressed only on a plain notice: never when the layer offers a
  // forbidden choice, and never in a layer with form fields, where "Continue" submits what is filled in.
  const pick =
    allowed.find((c) => !ACK.test(c.label)) ??
    (choice.form || labels.some((l) => FORBIDDEN.test(l))
      ? undefined
      : allowed.find((c) => ACK.test(c.label)));
  if (!pick) return null;
  const btn = await frame.$(`[data-qa-cover-btn="${pick.i}"]`);
  if (!btn) return null;
  try {
    await btn.click({ timeout: 3000 });
  } catch {
    return null;
  } finally {
    await btn.dispose().catch(() => {});
  }
  return pick.label || 'close';
}

/** A point on the covering layer's empty backdrop (the layer itself or a text-free, non-interactive part of it), away
 * from its panel: viewport corners and edge midpoints, top document only. Null when the layer has no empty area. */
async function backdropPoint(page: Page): Promise<{ x: number; y: number } | null> {
  return (await page
    .evaluate(
      `(()=>{const root=document.querySelector('[data-qa-cover]');if(!root)return null;
  const W=innerWidth,H=innerHeight,m=12;const pts=[[m,H-m],[W-m,H-m],[m,H/2],[W-m,H/2],[W/2,H-m],[m,m],[W-m,m]];
  for(const [x,y] of pts){const h=document.elementFromPoint(x,y);if(!h||!(h===root||root.contains(h)))continue;
   if(h!==root&&((h.innerText||'').trim()||/^(IMG|SVG|VIDEO|CANVAS|IFRAME)$/i.test(h.tagName)))continue;
   if(h.closest('a,button,input,select,textarea,label,[role=button],[role=link],[role=checkbox],[role=radio],[tabindex]:not([tabindex="-1"])'))continue;
   return {x:Math.round(x),y:Math.round(y)};}
  return null;})()`,
    )
    .catch(() => null)) as { x: number; y: number } | null;
}

const cleanup = async (page: Page) => {
  for (const f of page.frames())
    await f
      .evaluate(
        `document.querySelectorAll('[data-qa-cover],[data-qa-cover-btn]').forEach(n=>{n.removeAttribute('data-qa-cover');n.removeAttribute('data-qa-cover-btn');})`,
      )
      .catch(() => {});
};

export async function present(page: Page, el: ElementHandle<Element>): Promise<Presented> {
  const closed: string[] = [];
  let scrolled = false;
  let p = await probe(el);
  if (!p || p.skip) return { visible: !!p, clear: true, scrolled, closed };
  // Comfortable position: fully on screen and away from the edges sticky bars occupy.
  const vh = (await page.evaluate('innerHeight')) as number;
  if (!p.inView || p.rect.y < vh * 0.12 || p.rect.y + p.rect.height > vh * 0.88) {
    await smoothCentre(page, el);
    scrolled = true;
    p = await probe(el);
  }
  let escTried = false,
    outsideTried = false;
  for (let round = 0; p && !p.skip && !p.clear && round < 4; round++) {
    const c = p.cover;
    if (c?.kind === 'sticky-edge') {
      // Move the target out of the bar's band (a header at the top pushes the target down, a footer up).
      const dy = c.top <= 2 ? -(c.height + 24) : c.height + 24;
      await glide(page, dy);
      await page.waitForTimeout(120);
      scrolled = true;
    } else if (c?.kind === 'blocker' || c?.kind === 'overlay') {
      // Close it as a person would: its own close/reject control, else Escape, else (a layer spanning the viewport, i.e. a
      // modal with its backdrop) a click on the empty backdrop outside the panel. A small blocker (veil, banner in the
      // flow) may only be cleared through its own control.
      const pressed = await closeCover(page);
      if (pressed) closed.push(`${c.label || c.tag} → "${pressed}"`);
      else if (!escTried && (c.kind === 'overlay' || c.viewport)) {
        escTried = true;
        await page.keyboard.press('Escape').catch(() => {});
        closed.push(`${c.label || c.tag} → Escape`);
      } else if (!outsideTried && c.viewport) {
        outsideTried = true;
        const at = await backdropPoint(page);
        if (!at) break;
        await page.mouse.click(at.x, at.y);
        closed.push(`${c.label || c.tag} → click outside the panel`);
      } else break;
      await page.waitForTimeout(500);
    } else break;
    await cleanup(page);
    p = await probe(el);
  }
  await cleanup(page);
  if (p && p.offscreen) {
    await el.evaluate(landFn).catch(() => {});
    scrolled = true;
    p = await probe(el);
    await cleanup(page);
  }
  if (!p || p.skip) return { visible: true, clear: true, scrolled, closed };
  // Still not on screen (e.g. inside a scroll container the page cannot bring into view): leave it to the browser.
  if (p.offscreen) return { visible: true, clear: true, scrolled, closed };
  // Only fixed/sticky layers and dialogs block an action; an in-flow element on top (a floating field label, a styled
  // overlay span) is left to the browser's own actionability checks.
  if (!p.clear && p.cover?.kind === 'element')
    return { visible: true, clear: true, scrolled, closed, point: p.point, rect: p.rect };
  return {
    visible: true,
    clear: p.clear,
    scrolled,
    closed,
    ...(p.clear
      ? {}
      : {
          coveredBy: p.cover
            ? `${p.cover.kind}: ${p.cover.tag}${p.cover.role ? '[' + p.cover.role + ']' : ''} "${p.cover.label}"`
            : 'unknown element',
        }),
    point: p.point,
    rect: p.rect,
  };
}

/** Is the element (or its visible label) the topmost thing at its own position? */
const clearMarks = new Function(
  'e',
  "var w=e.ownerDocument.defaultView;while(w.frameElement)w=w.frameElement.ownerDocument.defaultView;[w.document].concat([].slice.call(w.document.querySelectorAll('iframe')).map(function(f){try{return f.contentDocument}catch(x){return null}})).forEach(function(d){if(d)d.querySelectorAll('[data-qa-cover]').forEach(function(n){n.removeAttribute('data-qa-cover');});});",
) as (e: Element) => void;
export async function isClear(el: ElementHandle<Element>) {
  const p = await probe(el);
  await el.evaluate(clearMarks).catch(() => {});
  return !!p && (p.skip || p.clear || p.cover?.kind === 'element');
}

// ---------- review-video presentation (recording only) ----------
// A visible pointer that moves to each target and ripples on click, and an on-page copy of an opened native <select>
// list (the OS draws the real one outside the page, so recordings never show it). Both are pointer-events:none,
// aria-hidden, marked data-qa-presentation (skipped by the observation) and hidden before every evidence screenshot.
export const SHOW_SCRIPT = `(()=>{if(window.__qaShow)return;const NS='data-qa-presentation';
 const make=()=>{let c=document.getElementById('__qa_cursor');if(c)return c;c=document.createElement('div');c.id='__qa_cursor';c.setAttribute(NS,'1');c.setAttribute('aria-hidden','true');
  c.style.cssText='position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transition:transform .32s ease,opacity .2s;opacity:0;transform:translate(-40px,-40px)';
  if(window.__qaTouch){c.style.width='34px';c.style.height='34px';c.style.borderRadius='50%';c.style.background='rgba(40,40,40,.38)';c.style.border='2px solid rgba(255,255,255,.95)';c.style.boxShadow='0 0 6px rgba(0,0,0,.35)';}
  else c.innerHTML='<svg width="22" height="22" viewBox="0 0 22 22"><path d="M2 1 L2 18 L6.5 13.8 L9.6 20.6 L12.6 19.3 L9.6 12.6 L15.6 12.6 Z" fill="#111" stroke="#fff" stroke-width="1.4"/></svg>';
  (document.documentElement||document.body).appendChild(c);return c;};
 const ripple=(x,y)=>{const r=document.createElement('div');r.setAttribute(NS,'1');r.setAttribute('aria-hidden','true');r.style.cssText='position:fixed;left:'+(x-24)+'px;top:'+(y-24)+'px;width:48px;height:48px;border-radius:50%;border:4px solid #ff3b30;background:rgba(255,59,48,.3);z-index:2147483646;pointer-events:none;transition:transform .6s ease,opacity .6s ease;transform:scale(.4);opacity:1';(document.documentElement||document.body).appendChild(r);requestAnimationFrame(()=>{r.style.transform='scale(1.8)';r.style.opacity='0';});setTimeout(()=>r.remove(),750);};
 const style=()=>{if(document.getElementById('__qa_style'))return;const st=document.createElement('style');st.id='__qa_style';st.setAttribute(NS,'1');st.textContent='@keyframes __qaPulse{0%{transform:scale(.55);opacity:.95}70%{transform:scale(1.15);opacity:.85}100%{transform:scale(1);opacity:.9}}';(document.head||document.documentElement).appendChild(st);};
 window.__qaShow={
  // Attention ring: a red circle pulses around the point the next action targets, then stays until the click ripple.
  focus(x,y){style();{const c=document.getElementById('__qa_cursor');if(c)c.style.transition=window.__qaTouch?'opacity .12s':'transform .32s ease,opacity .2s';}const old=document.getElementById('__qa_ring');if(old)old.remove();const r=document.createElement('div');r.id='__qa_ring';r.setAttribute(NS,'1');r.setAttribute('aria-hidden','true');
   r.style.cssText='position:fixed;left:'+(x-26)+'px;top:'+(y-26)+'px;width:52px;height:52px;border-radius:50%;border:4px solid #ff3b30;background:rgba(255,59,48,.14);box-shadow:0 0 0 3px rgba(255,255,255,.85),0 0 14px rgba(255,59,48,.6);z-index:2147483646;pointer-events:none;animation:__qaPulse .42s ease-out 2';
   (document.documentElement||document.body).appendChild(r);setTimeout(()=>{r.style.transition='opacity .35s';r.style.opacity='0';setTimeout(()=>r.remove(),400);},1400);},
  // Touch devices: no pointer floats over the page; a finger dot appears only while touching.
  move(x,y){const c=make();if(window.__qaTouch){c.style.opacity='0';c.style.transform='translate('+(x-17)+'px,'+(y-17)+'px)';return;}c.style.opacity='1';c.style.transform='translate('+(x-2)+'px,'+(y-1)+'px)';},
  touchDown(x,y){const c=make();c.style.transition='opacity .12s';c.style.transform='translate('+(x-17)+'px,'+(y-17)+'px)';c.style.opacity='1';},
  touchUp(delay){const c=make();setTimeout(()=>{c.style.transition='opacity .3s';c.style.opacity='0';},delay||250);},
  click(x,y){if(window.__qaTouch){this.touchDown(x,y);ripple(x,y);this.touchUp(450);return;}this.move(x,y);ripple(x,y);ripple(x,y);},
  // Drag: a dashed path through the points; the pointer (or the finger dot on touch devices) glides along it.
  drag(pts,ms){const NSV='http://www.w3.org/2000/svg';const sv=document.createElementNS(NSV,'svg');sv.setAttribute(NS,'1');sv.setAttribute('aria-hidden','true');
   sv.style.cssText='position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483645;pointer-events:none';
   const pl=document.createElementNS(NSV,'polyline');pl.setAttribute('points',pts.map(p=>p.x+','+p.y).join(' '));pl.setAttribute('fill','none');pl.setAttribute('stroke','#ff3b30');pl.setAttribute('stroke-width','3');pl.setAttribute('stroke-dasharray','8 6');pl.setAttribute('stroke-linecap','round');pl.setAttribute('stroke-linejoin','round');
   const e=pts[pts.length-1];const end=document.createElementNS(NSV,'circle');end.setAttribute('cx',e.x);end.setAttribute('cy',e.y);end.setAttribute('r','7');end.setAttribute('fill','none');end.setAttribute('stroke','#ff3b30');end.setAttribute('stroke-width','3');
   sv.appendChild(pl);sv.appendChild(end);(document.documentElement||document.body).appendChild(sv);
   const touch=!!window.__qaTouch,c=make(),off=touch?17:2,offY=touch?17:1,seg=Math.max(16,ms/Math.max(1,pts.length-1));
   if(touch)this.touchDown(pts[0].x,pts[0].y);else this.move(pts[0].x,pts[0].y);
   if(!ms){c.style.transition='transform 40ms linear,opacity .2s';return;} // the engine moves the pointer itself, step by step with the real drag
   c.style.transition='transform '+seg+'ms linear,opacity .2s';
   pts.slice(1).forEach((p,k)=>setTimeout(()=>{c.style.transform='translate('+(p.x-off)+'px,'+(p.y-offY)+'px)';},20+k*seg));
   setTimeout(()=>{c.style.transition='transform .32s ease,opacity .2s';if(touch)this.touchUp(150);},ms+80);},
  // Pinch (touch): two finger dots moving apart (zoom in) or together.
  pinch(x,y,scale,ms){const d0=40,d1=Math.max(8,Math.min(300,40*scale));const dots=[-1,1].map(sgn=>{const d=document.createElement('div');d.setAttribute(NS,'1');d.setAttribute('aria-hidden','true');
    d.style.cssText='position:fixed;left:'+(x+sgn*d0-17)+'px;top:'+(y-17)+'px;width:34px;height:34px;border-radius:50%;background:rgba(40,40,40,.38);border:2px solid rgba(255,255,255,.95);z-index:2147483646;pointer-events:none;transition:left '+ms+'ms linear,opacity .3s';(document.documentElement||document.body).appendChild(d);return [d,sgn];});
   requestAnimationFrame(()=>requestAnimationFrame(()=>dots.forEach(([d,sgn])=>{d.style.left=(x+sgn*d1-17)+'px';})));setTimeout(()=>dots.forEach(([d])=>{d.style.opacity='0';setTimeout(()=>d.remove(),350);}),ms+200);},
  // Wheel: a badge beside the pointer showing the wheel direction.
  wheel(x,y,dy){this.move(x,y);const b=document.createElement('div');b.setAttribute(NS,'1');b.setAttribute('aria-hidden','true');
   b.textContent=(dy<0?'\u25B2':'\u25BC')+' wheel';b.style.cssText='position:fixed;left:'+(x+16)+'px;top:'+(y-34)+'px;padding:3px 8px;border-radius:12px;background:#ff3b30;color:#fff;font:600 13px system-ui,sans-serif;z-index:2147483646;pointer-events:none;transition:opacity .4s,transform .9s ease;opacity:1';
   (document.documentElement||document.body).appendChild(b);requestAnimationFrame(()=>{b.style.transform='translateY('+(dy<0?-14:14)+'px)';});setTimeout(()=>{b.style.opacity='0';setTimeout(()=>b.remove(),450);},1100);},
  hide(){const c=document.getElementById('__qa_cursor');if(c)c.style.opacity='0';document.querySelectorAll('['+NS+']:not(#__qa_cursor)').forEach(n=>n.remove());},
  listbox(rect,options,selected){const box=document.createElement('div');box.setAttribute(NS,'1');box.setAttribute('aria-hidden','true');
   const top=rect.y+rect.height+2,room=innerHeight-top-8,rowH=24,rows=Math.max(3,Math.min(options.length,10,Math.floor(room/rowH)));
   const start=Math.max(0,Math.min(selected-Math.floor(rows/2),options.length-rows));
   box.style.cssText='position:fixed;left:'+rect.x+'px;top:'+(room>=rowH*3?top:Math.max(4,rect.y-rows*rowH-2))+'px;min-width:'+Math.max(rect.width,140)+'px;background:#fff;border:1px solid #888;box-shadow:0 4px 14px rgba(0,0,0,.25);font:14px system-ui,sans-serif;z-index:2147483645;pointer-events:none';
   options.slice(start,start+rows).forEach((o,k)=>{const row=document.createElement('div');row.textContent=o;row.style.cssText='height:'+rowH+'px;line-height:'+rowH+'px;padding:0 10px;white-space:nowrap;'+(start+k===selected?'background:#1a73e8;color:#fff':'color:#111');box.appendChild(row);});
   (document.documentElement||document.body).appendChild(box);return true;}
 };})()`;

export async function installShow(context: BrowserContext, touch = false) {
  if (touch) await context.addInitScript('window.__qaTouch=true');
  await context.addInitScript(SHOW_SCRIPT);
}
export async function showDrag(page: Page, points: { x: number; y: number }[], ms: number) {
  const pts = points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  await page
    .evaluate(`(${SHOW_SCRIPT}),window.__qaShow.drag(${JSON.stringify(pts)},${Math.round(ms)})`)
    .catch(() => {});
}
export async function showAt(page: Page, x: number, y: number, touch: boolean) {
  await page
    .evaluate(
      `window.__qaShow&&window.__qaShow.${touch ? 'touchDown' : 'move'}(${Math.round(x)},${Math.round(y)})`,
    )
    .catch(() => {});
}
export async function showPinch(page: Page, x: number, y: number, scale: number) {
  await page
    .evaluate(
      `(${SHOW_SCRIPT}),window.__qaShow.pinch(${Math.round(x)},${Math.round(y)},${Number(scale)},500)`,
    )
    .catch(() => {});
}
export async function showWheel(page: Page, x: number, y: number, dy: number) {
  await page
    .evaluate(
      `(${SHOW_SCRIPT}),window.__qaShow.wheel(${Math.round(x)},${Math.round(y)},${Math.round(dy)})`,
    )
    .catch(() => {});
}
export async function showHide(page: Page) {
  await page.evaluate(`window.__qaShow&&window.__qaShow.hide()`).catch(() => {});
}
export async function showFocus(page: Page, x: number, y: number) {
  await page
    .evaluate(`(${SHOW_SCRIPT}),window.__qaShow.focus(${Math.round(x)},${Math.round(y)})`)
    .catch(() => {});
}
export async function showPointer(page: Page, x: number, y: number, click: boolean) {
  await page
    .evaluate(
      `(${SHOW_SCRIPT}),window.__qaShow.${click ? 'click' : 'move'}(${Math.round(x)},${Math.round(y)})`,
    )
    .catch(() => {});
}
/** Draws the opened list of a native select with the chosen option highlighted, for ~0.7 s, then removes it. */
export async function showSelect(page: Page, el: ElementHandle<Element>, option: string) {
  const info = await el
    .evaluate((e: any, label: string) => {
      if (e.tagName !== 'SELECT') return null;
      const opts = [...e.options].map((o: any) => String(o.label || o.text));
      const i = opts.findIndex((o) => o === label || o.trim() === label.trim());
      const r = e.getBoundingClientRect();
      return {
        opts,
        i: i < 0 ? e.selectedIndex : i,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      };
    }, option)
    .catch(() => null);
  if (!info) return false;
  await showPointer(
    page,
    info.rect.x + info.rect.width / 2,
    info.rect.y + info.rect.height / 2,
    false,
  );
  await page.waitForTimeout(300);
  await showFocus(page, info.rect.x + info.rect.width / 2, info.rect.y + info.rect.height / 2);
  await page.waitForTimeout(420);
  await showPointer(
    page,
    info.rect.x + info.rect.width / 2,
    info.rect.y + info.rect.height / 2,
    true,
  );
  await page
    .evaluate(
      `(${SHOW_SCRIPT}),window.__qaShow.listbox(${JSON.stringify(info.rect)},${JSON.stringify(info.opts)},${info.i})`,
    )
    .catch(() => {});
  await page.waitForTimeout(750);
  await showHide(page);
  return true;
}
