/** Observing a page: the elements a person could see and use, with refs the controller can name. */
import type { Page, ElementHandle } from 'playwright';
import {
  type ObservedElement,
  type PageObservation,
  structureKey,
  anchorKey,
  type CompactElement,
} from '../../data/observation.js';
export {
  type ElementSignature,
  type ObservedElement,
  type PageObservation,
  needsVision,
  structureKey,
  anchorKey,
  type CompactElement,
} from '../../data/observation.js';

const STATE_KEY = '__qaRefs';
// Shared in-page helpers. Everything below runs inside the browser.
const collectScript = `(()=>{
 const w=window;
 let state=w['${STATE_KEY}'];
 if(!state||state.doc!==document){state={doc:document,map:new WeakMap(),byRef:new Map(),serial:0};w['${STATE_KEY}']=state;}
 const refOf=el=>{let r=state.map.get(el);if(!r){r='e'+(++state.serial);state.map.set(el,r);state.byRef.set(r,new WeakRef(el));}return r;};
 const INTERACTIVE='a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=combobox],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
 const TEXTY=new Set(['H1','H2','H3','H4','H5','H6','P','LI','TD','TH','DT','DD','LABEL','LEGEND','CAPTION','FIGCAPTION','BLOCKQUOTE','PRE','SUMMARY','OPTION','SPAN','DIV','STRONG','EM','B','I','SMALL','TIME','ADDRESS','CITE','Q','MARK','DEL','INS','SUB','SUP','A','BUTTON']);
 const SKIP=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','PATH','HEAD','META','LINK','TITLE','BR','WBR']);
 const vw=innerWidth,vh=innerHeight,sx=scrollX,sy=scrollY;
 const norm=s=>(s||'').replace(/\\s+/g,' ').trim();
 const implicitRole=el=>{const t=el.tagName;if(t==='A'&&el.hasAttribute('href'))return 'link';if(t==='BUTTON')return 'button';if(t==='SELECT')return 'combobox';if(t==='TEXTAREA')return 'textbox';if(t==='INPUT'){const ty=(el.getAttribute('type')||'text').toLowerCase();if(ty==='checkbox')return 'checkbox';if(ty==='radio')return 'radio';if(ty==='submit'||ty==='button'||ty==='reset'||ty==='image')return 'button';if(ty==='range')return 'slider';if(ty==='number')return 'spinbutton';if(ty==='search')return 'searchbox';if(ty==='hidden')return null;if(ty==='file')return 'file-input';return 'textbox';}if(/^H[1-6]$/.test(t))return 'heading';if(t==='IMG')return 'img';if(t==='VIDEO')return 'video';if(t==='AUDIO')return 'audio';if(t==='SUMMARY')return 'button';if(t==='OPTION')return 'option';if(t==='LI')return 'listitem';if(t==='TD'||t==='TH')return 'cell';if(t==='NAV')return 'navigation';if(t==='MAIN')return 'main';if(t==='DIALOG')return 'dialog';return null;};
 const labelText=el=>{const parts=[];const al=el.getAttribute('aria-label');if(al)parts.push(al);const lb=el.getAttribute('aria-labelledby');if(lb)for(const id of lb.split(/\\s+/)){const n=document.getElementById(id);if(n)parts.push(n.innerText||n.textContent||'');}if(el.labels&&el.labels.length)for(const l of el.labels)parts.push(l.innerText||l.textContent||'');if(el.tagName==='IMG'&&el.alt)parts.push(el.alt);const ph=el.getAttribute('placeholder');if(!parts.length&&ph)parts.push(ph);const ti=el.getAttribute('title');if(!parts.length&&ti)parts.push(ti);if(!parts.length){const img=el.querySelector&&el.querySelector('img[alt]');if(img&&img.alt)parts.push(img.alt);}if(!parts.length&&el.tagName==='INPUT'&&/^(submit|button|reset)$/i.test(el.type)&&el.value)parts.push(el.value);return norm(parts.join(' '));};
 const visible=(el,r)=>{if(!r||r.width<=0||r.height<=0)return false;const cs=getComputedStyle(el);if(cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse'||parseFloat(cs.opacity)===0)return false;if(r.bottom<=-20000||r.right<=-20000)return false;const ah=el.closest('[aria-hidden="true"]');if(ah){/* aria-hidden hides from assistive tech, not from the screen: keep rendered interactive controls (e.g. icon-only +/- steppers), and keep rendered text inside a small aria-hidden region (the visual twin of screen-reader-only text, e.g. a displayed price). A large aria-hidden region is the page behind an open modal: its text stays out. Icon-font glyphs are not text. */const inter=el.matches(INTERACTIVE)&&r.width>=8&&r.height>=8&&cs.pointerEvents!=='none';if(!inter){const ar=ah.getBoundingClientRect();if(ar.width*ar.height>0.25*vw*vh||r.width<4||r.height<4)return false;if(/icon|symbol|awesome|glyph/i.test(cs.fontFamily))return false;}}return true;};
 // Screen-reader-only text (the "sr-only"/"visually-hidden" pattern): clipped to a 1-2 px box or by clip/clip-path, on the element or a close ancestor. It is in the DOM but not on screen.
 const srOnly=(el,r)=>{if(r.width<=2&&r.height<=2)return true;let a=el;for(let d=0;a&&a.nodeType===1&&d<4;d++,a=a.parentElement){const c=getComputedStyle(a);if(c.position!=='absolute'&&c.position!=='fixed')continue;const ar=a.getBoundingClientRect();if((ar.width<=2&&c.overflowX!=='visible')||(ar.height<=2&&c.overflowY!=='visible'))return true;if(c.clip&&c.clip!=='auto')return true;if(insetHides(c.clipPath))return true;}return false;};
 // clip-path inset() that removes the whole box (top+bottom or left+right >= 100%), e.g. inset(50%) or inset(0 100% 100% 0).
 const insetHides=cp=>{const m=/inset\\(([^)]*)\\)/.exec(cp||'');if(!m)return false;const v=m[1].split('round')[0].trim().split(/\\s+/).map(x=>x.endsWith('%')?parseFloat(x):0);const t=v[0]||0,r=v[1]??t,b=v[2]??t,l=v[3]??r;return t+b>=100||l+r>=100;};
 const PUA=/^[\\uE000-\\uF8FF\\s]+$/;
 const ownText=el=>{let t='';for(const n of el.childNodes)if(n.nodeType===3)t+=n.nodeValue;return norm(t);};
 const out=[];let shadowRoots=0,canvases=0,iframes=0,nativeSelects=0,canvasArea=0;const dialogs=[];
 // off: top-level viewport offset of a same-origin iframe's content; fdoc/fel: that iframe's document and element.
 const walk=(root,frame,off,fdoc,fel)=>{off=off||{x:0,y:0};fdoc=fdoc||document;
  const it=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT);
  let el=root.nodeType===1?root:it.nextNode();
  while(el){
   const tag=el.tagName;
   if(SKIP.has(tag)||tag.includes('-')&&!el.shadowRoot&&false){el=it.nextNode();continue;}
   if(el.shadowRoot){shadowRoots++;walk(el.shadowRoot,frame,off,fdoc,fel);}
   if(tag==='CANVAS')canvases++;if(tag==='IFRAME')iframes++;if(tag==='SELECT')nativeSelects++;
   const lr=el.getBoundingClientRect();
   // Geometry in top-level viewport coordinates (elements inside an iframe are offset by the iframe's position).
   const r={x:lr.x+off.x,y:lr.y+off.y,width:lr.width,height:lr.height,left:lr.left+off.x,top:lr.top+off.y,right:lr.right+off.x,bottom:lr.bottom+off.y};
   if(tag==='CANVAS'&&r.width>0&&r.height>0){const ix=Math.max(0,Math.min(r.right,vw)-Math.max(r.left,0)),iy=Math.max(0,Math.min(r.bottom,vh)-Math.max(r.top,0));canvasArea+=ix*iy;}
   const fileInput=tag==='INPUT'&&(el.getAttribute('type')||'').toLowerCase()==='file';
   if(fileInput&&!visible(el,r)){out.push({ref:refOf(el),tag:'input',role:'file-input',name:labelText(el)||(el.getAttribute('accept')||''),text:'',box:{x:0,y:0,width:0,height:0},inViewport:false,interactive:true,state:['hidden','file-input'],sig:{...(el.id?{id:el.id}:{}),...(el.getAttribute('name')?{attrName:el.getAttribute('name')}:{}),type:'file'}});}
   if(visible(el,r)&&!SKIP.has(tag)){
    // A label whose checkbox/radio is visually hidden (custom-styled filters/options) IS the control a user clicks:
    // list it as an interactive element with the control's role and checked state.
    const ctl=tag==='LABEL'?el.control:null;
    const proxy=!!ctl&&(ctl.type==='checkbox'||ctl.type==='radio')&&!visible(ctl,ctl.getBoundingClientRect());
    const interactive=proxy||el.matches(INTERACTIVE)&&!(tag==='INPUT'&&el.type==='hidden');
    const role=proxy?ctl.type:(el.getAttribute('role')||implicitRole(el));
    if(role==='dialog'||role==='alertdialog')dialogs.push({ref:refOf(el),name:labelText(el)||norm((el.innerText||'').slice(0,120))});
    let text='';
    if(interactive)text=norm(el.innerText||el.textContent||'').slice(0,160);
    else if(TEXTY.has(tag)||role==='heading'){const own=ownText(el);if(own)text=own.slice(0,300);else if(/^H[1-6]$/.test(tag)||tag==='P'||tag==='LI'||tag==='TD'||tag==='TH'||tag==='LABEL'||tag==='DT'||tag==='DD'){const inner=norm(el.innerText||'');if(inner&&el.children.length<=3&&inner.length<=300)text=inner;}}
    if(text&&PUA.test(text))text='';
    if(interactive||text||role==='img'&&labelText(el)||tag==='VIDEO'||tag==='AUDIO'){
     const o={ref:refOf(el),tag:tag.toLowerCase(),role,name:labelText(el),text,box:{x:Math.round(r.x+sx),y:Math.round(r.y+sy),width:Math.round(r.width),height:Math.round(r.height)},inViewport:r.bottom>0&&r.right>0&&r.top<vh&&r.left<vw,interactive};
     if(frame)o.frame=frame;
     if(interactive){
      const near=(()=>{for(const anc of [el.parentElement,el.parentElement&&el.parentElement.parentElement]){if(!anc)continue;for(const lbl of anc.querySelectorAll('label,legend,[role=heading],h1,h2,h3,h4,h5,h6')){if(lbl.contains(el)||el.contains(lbl))continue;if(lbl.tagName==='LABEL'&&(lbl.control||lbl.querySelector('input,select,textarea,[role=checkbox],[role=radio],[role=switch]')))continue;const t=norm(lbl.innerText||lbl.textContent||'');if(t)return t.slice(0,60);}}return '';})();
      const g=el.parentElement&&el.parentElement.closest('[role=group],fieldset,[role=radiogroup],[role=listbox],[role=menu],[role=dialog],[aria-labelledby],[aria-label]');
      const gl=g&&g!==el?(labelText(g)||norm((g.querySelector('legend,label,h1,h2,h3,h4')||{}).innerText||'')):'';
      const useNear=near&&(!o.name||text.length<=2);
      if(useNear||gl)o.group=(useNear?near:gl).slice(0,60);
      if(!o.name&&!text){const svgT=el.querySelector('svg title, svg[aria-label]');if(svgT)o.name=norm(svgT.getAttribute&&svgT.getAttribute('aria-label')||svgT.textContent||'').slice(0,80);}
     }
     const lm=el.closest('header,nav,main,footer,form,dialog,aside,[role=dialog],[role=navigation],[role=main],[role=search],[role=banner],[role=contentinfo]');
     if(lm)o.landmark=(lm.tagName.toLowerCase())+(lm.id?'#'+lm.id:'')+(lm.getAttribute('aria-label')?'['+norm(lm.getAttribute('aria-label')).slice(0,40)+']':'');
     const sig={};if(el.id)sig.id=el.id;const cls=(typeof el.className==='string'?el.className:'').split(/\s+/).filter(Boolean).slice(0,4);if(cls.length)sig.classes=cls;const tid=el.getAttribute('data-testid')||el.getAttribute('data-test')||el.getAttribute('data-qa');if(tid)sig.testid=tid;const nm=el.getAttribute('name');if(nm)sig.attrName=nm;const ty=el.getAttribute('type');if(ty)sig.type=ty;o.sig=sig;
     if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'){if(el.type==='password')o.value='[PRIVATE]';else if(tag==='SELECT'){const s=el.selectedOptions&&el.selectedOptions[0];o.value=s?norm(s.label||s.text):'';}else if(el.type!=='checkbox'&&el.type!=='radio')o.value=String(el.value).slice(0,200);}
     if(el.isContentEditable&&!o.value)o.value=norm(el.innerText).slice(0,200);
     // Slider, splitter and spinner positions: the value a person reads off the control, with its range.
     if(!o.value){const rl=el.getAttribute('role')||'';if(/^(slider|spinbutton|separator|scrollbar|progressbar|meter)$/.test(rl)){const vt=el.getAttribute('aria-valuetext'),vn=el.getAttribute('aria-valuenow');if(vt||vn!==null){const mn=el.getAttribute('aria-valuemin'),mx=el.getAttribute('aria-valuemax');o.value=norm(vt||vn)+(mn!==null&&mx!==null?' (range '+mn+'–'+mx+')':'');}}}
     else if(tag==='INPUT'&&el.type==='range')o.value=o.value+' (range '+(el.min||0)+'–'+(el.max||100)+')';
     if(tag==='A'&&el.href)o.href=el.href.slice(0,300);
     const st=[];if(el.disabled||el.getAttribute('aria-disabled')==='true')st.push('disabled');if(el.checked||el.getAttribute('aria-checked')==='true'||proxy&&ctl.checked)st.push('checked');if(el.getAttribute('aria-selected')==='true'||(tag==='OPTION'&&el.selected))st.push('selected');if(el.getAttribute('aria-expanded')==='true')st.push('expanded');if(el.getAttribute('aria-expanded')==='false')st.push('collapsed');if(el.required)st.push('required');if(el.readOnly)st.push('readonly');if(el===document.activeElement||(root.activeElement&&root.activeElement===el))st.push('focused');if(el.getAttribute('aria-invalid')==='true')st.push('invalid');if(el.getAttribute('target')==='_blank')st.push('opens-new-tab');if(el.getAttribute('aria-haspopup'))st.push('has-popup');if(el.closest('[aria-hidden="true"]'))st.push('aria-hidden');if(tag==='SELECT')st.push('native-select');
     if(srOnly(el,r))st.push('screen-reader-only');
     // Media players: listed with their playback state so a probe of kind media can target them by ref.
     if(tag==='VIDEO'||tag==='AUDIO'){const src=el.currentSrc||el.getAttribute('src')||((el.querySelector('source')||{}).src)||'';if(!o.name)o.name=norm(src.split('/').pop().split('?')[0]).slice(0,80);st.push(el.ended?'ended':el.paused?'paused':'playing');if(el.muted)st.push('muted');if(el.error)st.push('media-error');if(el.hasAttribute('controls'))st.push('native-controls');}
     if(st.length)o.state=st;
     if(o.inViewport&&interactive){const cx=Math.min(vw-1,Math.max(0,r.x+r.width/2)),cy=Math.min(vh-1,Math.max(0,r.y+r.height/2));
      // Inside an iframe: the iframe must be on top at that point in the page, and the element on top inside the iframe.
      if(fel){const top=document.elementFromPoint(cx,cy);if(top&&top!==fel&&!fel.contains(top)&&!top.contains(fel))o.occluded=true;}
      if(!o.occluded){const lx=cx-off.x,ly=cy-off.y;let hit=fdoc.elementFromPoint(lx,ly);while(hit&&hit.shadowRoot){const c=hit.shadowRoot.elementFromPoint(lx,ly);if(!c||c===hit)break;hit=c;}if(hit&&hit!==el&&!el.contains(hit)&&!hit.contains(el))o.occluded=true;}}
     out.push(o);
    }
   }
   el=it.nextNode();
  }
 };
 walk(document.body||document.documentElement,'');
 for(const f of document.querySelectorAll('iframe')){try{const d=f.contentDocument;if(d&&d.body){const fr=f.getBoundingClientRect();walk(d.body,'iframe:'+(f.getAttribute('title')||f.getAttribute('name')||f.src||'').slice(0,80),{x:fr.left+f.clientLeft,y:fr.top+f.clientTop},d,f);}}catch(e){}}
 return {url:location.href,title:document.title,viewport:{width:vw,height:vh},scroll:{x:sx,y:sy},documentHeight:Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0),dialogs,elements:out,canvases,canvasCoverage:Math.round(100*canvasArea/(vw*vh))/100,iframes,shadowRoots,nativeSelects};
})()`;

export type RawObservation = Omit<PageObservation, 'truncation' | 'elements'> & {
  elements: ObservedElement[];
};
export async function snapshotElements(page: Page): Promise<RawObservation> {
  return page.evaluate(collectScript) as any;
}
export function withOrdinals(elements: ObservedElement[]) {
  const counts = new Map<string, number>();
  for (const e of elements) {
    const k = structureKey(e);
    const n = counts.get(k) ?? 0;
    e.ordinal = n;
    counts.set(k, n + 1);
  }
  const groups = new Map<string, ObservedElement[]>();
  for (const e of elements) {
    const k = anchorKey(e);
    let g = groups.get(k);
    if (!g) {
      g = [];
      groups.set(k, g);
    }
    g.push(e);
  }
  for (const g of groups.values())
    [...g]
      .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
      .forEach((e, i) => {
        e.anchorIndex = i;
      });
  return elements;
}
export async function observePage(
  page: Page,
  options: { maxChars?: number } = {},
): Promise<PageObservation & { index: ObservedElement[] }> {
  const maxChars = options.maxChars ?? 14000;
  const raw = await snapshotElements(page);
  const index = withOrdinals(raw.elements.map((e) => ({ ...e })));
  const all = raw.elements.map(({ sig, ordinal, ...e }) => e as ObservedElement);
  // Screen-reader-only text is listed last: its on-screen twin (if any) is what a user sees.
  const priority = (e: ObservedElement) =>
    (e.inViewport ? 0 : 2) +
    (e.interactive || e.role === 'heading' ? 0 : 1) +
    (e.state?.includes('screen-reader-only') ? 3 : 0);
  const ordered = all
    .map((e, i) => ({ e, i }))
    .sort((a, b) => priority(a.e) - priority(b.e) || a.i - b.i);
  const listed: ObservedElement[] = [];
  let used = 0;
  for (const { e } of ordered) {
    const size = JSON.stringify(compactElement(e)).length;
    if (used + size > maxChars) break;
    listed.push(e);
    used += size;
  }
  listed.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const omitted = all.length - listed.length;
  return {
    ...raw,
    index,
    elements: listed.map(compactElement),
    truncation: {
      listed: listed.length,
      total: all.length,
      omitted,
      omittedInteractive:
        all.filter((e) => e.interactive).length - listed.filter((e) => e.interactive).length,
      note: omitted
        ? 'Observation truncated to a character budget; omitted elements still exist. Use find to search the whole rendered page by text, label, value or href.'
        : 'Complete list of rendered text/interactive elements.',
    },
  };
}
export function compactElement(e: ObservedElement): CompactElement {
  const o: CompactElement = {
    ref: e.ref,
    tag: e.tag,
    text: e.text,
    at: [e.box.x, e.box.y, e.box.width, e.box.height],
  };
  if (e.role && e.role !== e.tag) o.role = e.role;
  if (e.name && e.name !== e.text) o.name = e.name;
  if (e.value) o.value = e.value;
  if (e.href) {
    try {
      const u = new URL(e.href);
      o.href = (u.pathname + u.search).slice(0, 90);
    } catch {
      o.href = e.href.slice(0, 90);
    }
  }
  if (e.state?.length) o.state = e.state;
  if (e.group) o.group = e.group;
  if (e.landmark) o.landmark = e.landmark;
  if (e.frame) o.frame = e.frame;
  if (!e.inViewport) o.offscreen = true;
  if (e.interactive) o.interactive = true;
  if (e.occluded) o.occluded = true;
  return o;
}
/** Whole-page text search with no model call. Matches name/text/value/href. */
export async function findElements(page: Page, query: string, limit = 24) {
  const raw = await snapshotElements(page);
  const q = query.toLowerCase().trim(),
    terms = q.split(/\s+/).filter(Boolean);
  if (!terms.length) throw Error('Empty find query');
  const isUrl = /^https?:\/\//.test(q),
    qPath = isUrl
      ? (() => {
          try {
            return new URL(q).pathname.replace(/\/$/, '');
          } catch {
            return null;
          }
        })()
      : null;
  // Text and labels outrank hrefs: a URL fragment appears in every link of a site section.
  const score = (e: ObservedElement) => {
    const name = e.name.toLowerCase(),
      text = e.text.toLowerCase(),
      value = (e.value ?? '').toLowerCase(),
      group = (e.group ?? '').toLowerCase();
    let s = 0;
    if (text === q || name === q) s += 100;
    else if (text.startsWith(q) || name.startsWith(q)) s += 60;
    else if (text.includes(q) || name.includes(q) || value.includes(q)) s += 40;
    else if (group === q) s += 45;
    else if (group.includes(q)) s += 30;
    else {
      const hay = name + ' ' + text + ' ' + value + ' ' + group;
      const hits = terms.filter((t) => hay.includes(t)).length;
      if (hits === terms.length) s += 20;
      else if (hits) s += 5 * hits;
    }
    if (e.href) {
      try {
        const u = new URL(e.href);
        const path = u.pathname.replace(/\/$/, '');
        if (qPath !== null) {
          if (path === qPath) s += 100;
          else if (path.startsWith(qPath + '/')) s += 10;
        } else if (path === ('/' + q).replace(/\/+/g, '/')) s += 50;
        else if (path.toLowerCase().endsWith('/' + q.replace(/^\//, ''))) s += 30;
      } catch {}
    }
    if (s > 0 && e.interactive) s += 1;
    // Screen-reader-only text is not on screen and cannot be captured: rank its visible twin first.
    if (s > 0 && e.state?.includes('screen-reader-only')) s = Math.max(1, s - 30);
    return s;
  };
  const matches = raw.elements
    .map((e) => ({ e, s: score(e) }))
    .filter((m) => m.s > 0)
    .sort((a, b) => b.s - a.s || a.e.box.y - b.e.box.y);
  const strong = matches.filter((m) => m.s >= 20);
  const chosen = (strong.length ? strong : matches).slice(0, limit);
  // Distinguish controls from plain content: a label can appear as listing text while the control with that
  // label sits in a collapsed group. Offer collapsed/expandable controls (aria-expanded=false, or "show
  // all/more"-style toggles) as places to look, language-neutral first.
  const pool = strong.length ? strong : matches,
    controls = pool.filter((m) => m.e.interactive).length;
  const expanders = controls
    ? []
    : raw.elements
        .filter(
          (e) =>
            e.interactive &&
            !/^(header|nav|footer|banner|navigation|contentinfo)\b/i.test(e.landmark ?? '') &&
            (e.state?.includes('collapsed') ||
              /\b(show|see|view)\s+(all|more)\b|\bmore\s+(filters|options)\b|^\+\s?\d+\s+more\b/i.test(
                e.name + ' ' + e.text,
              )),
        )
        .slice(0, 8)
        .map(compactElement);
  const controlNote =
    pool.length && !controls
      ? 'None of the matches is marked as a control; the text appears as page content. If you need a control (filter, option, button) with this label, it may be inside a collapsed group or behind a "show all" toggle: try one of expanders or the group\'s heading; a matched label next to a checkbox can still be clicked.'
      : undefined;
  return {
    query,
    url: raw.url,
    total: matches.length,
    strongMatches: strong.length,
    interactiveMatches: controls,
    contentMatches: pool.length - controls,
    ...(expanders.length ? { expanders } : {}),
    ...(controlNote ? { controlNote } : {}),
    matches: chosen.map((m) => ({ ...compactElement(m.e), matchScore: m.s })),
    note: matches.length
      ? strong.length
        ? undefined
        : 'Only weak partial-term matches; the exact text is not rendered on this page.'
      : 'No rendered element matched. Content may be inside a canvas/closed shadow root/cross-origin iframe, not yet loaded, or revealed only after interaction.',
  };
}
export async function resolveRef(page: Page, ref: string): Promise<ElementHandle<Element>> {
  if (!/^e[0-9]+$/.test(ref)) throw Error('Invalid ref format: ' + ref);
  const handle = (await page.evaluateHandle(
    ({ ref, key }) => {
      const s = (window as any)[key];
      const w = s?.byRef?.get(ref);
      const el = w?.deref();
      if (!el || !el.isConnected) return null;
      return el;
    },
    { ref, key: STATE_KEY },
  )) as any;
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    throw Error(
      'Stale or unknown ref ' +
        ref +
        ': the element is no longer in the document. Observe again and use a current ref.',
    );
  }
  return el;
}
/** Deterministic post-action receipt about one element; no business meaning. */
export async function describeRef(page: Page, ref: string) {
  try {
    const el = await resolveRef(page, ref);
    const info = await el.evaluate((e: any) => {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return {
        tag: e.tagName.toLowerCase(),
        role: e.getAttribute('role'),
        text: (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        value:
          e.type === 'password'
            ? '[PRIVATE]'
            : e.value !== undefined
              ? String(e.value).slice(0, 200)
              : undefined,
        box: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
        inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
        focused: document.activeElement === e,
        disabled: !!e.disabled,
        checked:
          e.checked === true || e.getAttribute('aria-checked') === 'true'
            ? true
            : e.checked === false || e.getAttribute('aria-checked') === 'false'
              ? false
              : undefined,
        selected:
          e.getAttribute('aria-selected') === 'true' ||
          e.getAttribute('aria-current') === 'true' ||
          e.getAttribute('aria-current') === 'date'
            ? true
            : e.getAttribute('aria-selected') === 'false'
              ? false
              : undefined,
        pressed:
          e.getAttribute('aria-pressed') === 'true'
            ? true
            : e.getAttribute('aria-pressed') === 'false'
              ? false
              : undefined,
        expanded: e.getAttribute('aria-expanded'),
        connected: e.isConnected,
        opensNewTab: e.closest && e.closest('a[target=_blank]') ? true : false,
      };
    });
    await el.dispose();
    return { ref, ...info };
  } catch (e) {
    return { ref, stale: true, error: String(e) };
  }
}
/** Read-only list reader: from one item of a repeated structure (or its container) return sibling items as compact
 * records — text lines, link paths and the refs already assigned inside each item. Structure-only heuristics:
 * table rows, or the nearest ancestor whose parent holds >=3 siblings with the same tag and a shared class/testid. */
export async function extractItems(page: Page, ref: string, limit = 8) {
  if (!/^e[0-9]+$/.test(ref)) throw Error('Invalid ref format: ' + ref);
  return (await page.evaluate(
    `(${EXTRACT_SCRIPT})(${JSON.stringify({ ref, key: STATE_KEY, limit })})`,
  )) as any;
}
// Plain-JS page script (kept as a string so the TS toolchain injects no helpers into page code).
const EXTRACT_SCRIPT = String.raw`({ref,key,limit})=>{
  const s=window[key];const el=s?.byRef?.get(ref)?.deref();
  if(!el||!el.isConnected)throw Error('Stale or unknown ref '+ref+': observe again and use a current ref.');
  const norm=(t)=>(t||'').replace(/[ \t]+/g,' ').trim();
  const sigOf=(e)=>({tag:e.tagName,cls:new Set([...e.classList]),testid:e.getAttribute('data-testid')});
  const alike=(a,b)=>{if(a.tagName!==b.tagName)return false;const x=sigOf(a),y=sigOf(b);if(x.testid||y.testid)return x.testid===y.testid;if(!x.cls.size&&!y.cls.size)return true;for(const c of x.cls)if(y.cls.has(c))return true;return false;};
  const shown=(e)=>{const r=e.getBoundingClientRect();const cs=getComputedStyle(e);return r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden';};
  const siblingsLike=(a)=>a.parentElement?[...a.parentElement.children].filter(c=>alike(c,a)&&shown(c)):[a];
  // Two siblings sharing a class or testid already form a list; bare same-tag siblings need three.
  const enough=(group)=>group.length>=3||(group.length===2&&(!!group[0].getAttribute('data-testid')||group[0].classList.length>0));
  let items=[],basis='';
  const row=el.closest('tr');
  if(row&&row.parentElement){items=[...row.parentElement.children].filter(c=>c.tagName==='TR'&&shown(c));basis='table rows';}
  if(!items.length){
   // Container given: its own children repeat.
   const kids=[...el.children].filter(shown);const groups=kids.map(k=>kids.filter(o=>alike(o,k)));const best=groups.reduce((a,g)=>g.length>a.length?g:a,[]);
   if(enough(best)){items=best;basis='children of the given container';}
  }
  if(!items.length){
   let a=el;for(let depth=0;a&&a!==document.body&&depth<10;depth++,a=a.parentElement){const sib=siblingsLike(a);if(enough(sib)){items=sib;basis='repeated ancestor of the given element ('+depth+' levels up)';break;}}
  }
  if(!items.length)return {ref,itemCount:0,items:[],note:'No repeated structure found around this element. Give the ref of one item (e.g. a result title) or the list container.'};
  let headers=[];
  if(basis==='table rows'){const t=el.closest('table');headers=[...(t?.querySelectorAll('thead th')??[])].map(h=>norm(h.innerText).slice(0,40));}
  const pivot=items.findIndex(i=>i===el||i.contains(el));
  const start=pivot>=limit?Math.max(0,pivot-Math.floor(limit/2)):0;
  const pathOf=(h)=>{try{const u=new URL(h,location.href);return u.origin===location.origin?u.pathname:u.host+u.pathname;}catch{return String(h).split('?')[0];}};
  const records=items.slice(start,start+limit).map((item,k)=>{
   let lines;
   if(headers.length&&item.tagName==='TR'){lines=[...item.children].map((c,i)=>{const t=norm(c.innerText).replace(/\s*\n\s*/g,' · ');return t?(headers[i]?headers[i]+': ':'')+t:'';}).filter(Boolean);}
   else{const seen=new Set();lines=norm(item.innerText).split(/\n+/).map(norm).filter(l=>l&&!seen.has(l)&&(seen.add(l),true));}
   lines=lines.slice(0,16).map(l=>l.length>140?l.slice(0,139)+'…':l);
   const links=[...new Set([...item.querySelectorAll('a[href]')].map(a=>pathOf(a.getAttribute('href'))))].slice(0,2);
   const refs=[];for(const d of [item,...item.querySelectorAll('*')]){const r=s.map.get(d);if(r&&shown(d)){const t=norm(d.innerText||d.getAttribute('aria-label')||d.value||'').replace(/\s*\n\s*/g,' · ');refs.push(r+' '+d.tagName.toLowerCase()+(t?' "'+(t.length>60?t.slice(0,59)+'…':t)+'"':''));if(refs.length>=10)break;}}
   return {index:start+k,...(start+k===pivot?{containsGivenRef:true}:{}),lines,links,refs};
  });
  return {ref,basis,itemCount:items.length,shown:{from:start,to:start+records.length-1},...(headers.length?{headers}:{}),items:records,note:'Reading aid only: lines are the rendered text of each item (may include text meant for screen readers). To verify a value, capture its ref; refs listed are current.'};
 }`;

/** On-screen twin of a screen-reader-only element: sites often render a value twice, once clipped for assistive
 * tech ("Price $ 119") and once on screen (aria-hidden "$119"). Searches up to four ancestors for rendered text
 * elements that share the value (all numbers, else the longest common run of characters) and returns their refs
 * (assigning refs when the observation had not listed them). Structure-only; no site rules. */
export async function visibleTwins(
  page: Page,
  ref: string,
  limit = 3,
): Promise<{ ref: string; text: string }[]> {
  if (!/^e[0-9]+$/.test(ref)) return [];
  return (await page
    .evaluate(`(${TWIN_SCRIPT})(${JSON.stringify({ ref, key: STATE_KEY, limit })})`)
    .catch(() => [])) as any;
}
const TWIN_SCRIPT = String.raw`({ref,key,limit})=>{
  const s=window[key];const el=s?.byRef?.get(ref)?.deref();if(!el||!el.isConnected)return [];
  const flat=(t)=>(t||'').replace(/\s+/g,'').toLowerCase();
  const want=flat(el.textContent);if(!want)return [];
  const nums=(el.textContent||'').match(/\d+(?:[.,]\d+)*/g)||[];
  const refOf=(e)=>{let r=s.map.get(e);if(!r){r='e'+(++s.serial);s.map.set(e,r);s.byRef.set(r,new WeakRef(e));}return r;};
  const shown=(e)=>{const r=e.getBoundingClientRect();if(r.width<4||r.height<4)return false;for(let a=e;a&&a.nodeType===1;a=a.parentElement){const c=getComputedStyle(a);if(c.display==='none'||c.visibility==='hidden'||parseFloat(c.opacity)===0)return false;if((c.position==='absolute'||c.position==='fixed')&&c.clip&&c.clip!=='auto')return false;}return true;};
  const lcs=(a,b)=>{let best=0;const prev=new Array(b.length+1).fill(0);for(let i=1;i<=a.length;i++){let diag=0;for(let j=1;j<=b.length;j++){const tmp=prev[j];prev[j]=a[i-1]===b[j-1]?diag+1:0;if(prev[j]>best)best=prev[j];diag=tmp;}}return best;};
  for(let a=el.parentElement,d=0;a&&a!==document.body&&d<4;a=a.parentElement,d++){
   const found=[];
   for(const c of a.querySelectorAll('*')){
    if(c===el||c.contains(el)||el.contains(c)||!shown(c))continue;
    const raw=(c.innerText||'').replace(/\s+/g,' ').trim();const t=flat(raw);if(!t||t.length>160)continue;
    if(nums.length&&!nums.every(n=>t.includes(n.replace(/\s+/g,''))))continue;
    // With numbers in the value, matching all of them is the main signal ("30 products" -> "30"); otherwise a run of 3+ characters.
    const common=lcs(t,want);if(common<(nums.length?Math.min(2,want.length):Math.min(3,want.length)))continue;
    found.push({c,raw,score:common-2*(t.length-common)});
   }
   if(found.length){found.sort((x,y)=>y.score-x.score);const out=[];for(const f of found){if(out.some(o=>o.el.contains(f.c)||f.c.contains(o.el)))continue;out.push({el:f.c,ref:refOf(f.c),text:f.raw.slice(0,80)});if(out.length>=limit)break;}return out.map(o=>({ref:o.ref,text:o.text}));}
  }
  return [];
 }`;
