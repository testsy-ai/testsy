/** What the UI monitor looks for: the in-page script and the schema of a UI finding. */
import { z } from 'zod';

/** In-page checks on the current viewport. Conservative: intentional truncation (ellipsis, line clamp), scrollable
 * containers, hidden/transparent elements, nested elements and our own presentation layer are skipped. */
export /** In-page checks on the current viewport (plain JS string: evaluated in the page). */
const DOM_UI_SCRIPT = `(()=>{
 const W=innerWidth,H=innerHeight,out=[];
 const pres=(e)=>!!e.closest('[data-qa-presentation]');
 // Fixed/sticky bars and floating layers legitimately pass over content while scrolling.
 // Floating layers (date pickers, menus, listboxes, tooltips, popovers) are drawn over the form on purpose.
 const floating=(e)=>{if(e.closest('[role=listbox],[role=menu],[role=tooltip],[role=grid],[role=dialog],[popover],dialog'))return true;for(let p=e;p&&p!==document.body;p=p.parentElement){const cs=getComputedStyle(p);if(cs.position==='absolute'&&parseInt(cs.zIndex)>=5)return true;}return false;};
 const stuck=(e)=>{for(let p=e;p&&p!==document.body;p=p.parentElement){const ps=getComputedStyle(p).position;if(ps==='fixed'||ps==='sticky')return true;}return false;};
 // Visible = rendered, in the viewport, not transparent through any ancestor, not a screen-reader-only or closed popover text.
 const fade=new Map();const faded=(e)=>{if(!e||e===document.body)return false;if(fade.has(e))return fade.get(e);const cs=getComputedStyle(e);const v=parseFloat(cs.opacity)<0.1||(cs.position==='absolute'&&cs.clip&&cs.clip!=='auto')||/inset\\([^)]*(50%|100%)|circle\\(0/.test(cs.clipPath||'')||(e.hasAttribute('popover')&&!e.matches(':popover-open'))||faded(e.parentElement);fade.set(e,v);return v;};
 const shown=(e)=>{const cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden'||faded(e))return false;const r=e.getBoundingClientRect();return r.width>2&&r.height>2&&r.bottom>0&&r.right>0&&r.top<H&&r.left<W;};
 const box=(r)=>({x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)});
 const txt=(e)=>(e.innerText||e.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim().slice(0,80);
 const all=[...document.querySelectorAll('body *')].filter(e=>!pres(e)&&!/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|G|BR|HTML|HEAD|META|LINK)$/i.test(e.tagName));
 const visible=all.filter(shown).slice(0,1500);
 // 1. Text clipped by its own box (hidden overflow without an ellipsis or line clamp).
 for(const e of visible){
  const cs=getComputedStyle(e),el=e;
  if(!el.innerText||!/hidden|clip/.test(cs.overflowX+cs.overflowY))continue;
  if(cs.textOverflow==='ellipsis'||cs.webkitLineClamp&&cs.webkitLineClamp!=='none'||cs.lineClamp&&cs.lineClamp!=='none')continue;
  const ox=el.scrollWidth-el.clientWidth,oy=el.scrollHeight-el.clientHeight;
  if((ox>4&&/hidden|clip/.test(cs.overflowX))||(oy>6&&/hidden|clip/.test(cs.overflowY))){
   // Only when the hidden part is text: the deepest text-bearing child extends past the box.
   const r=e.getBoundingClientRect();const kids=[...e.querySelectorAll('*'),e].filter(k=>[...k.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()));
   const spill=kids.some(k=>{const kr=k.getBoundingClientRect();return kr.right>r.right+4||kr.bottom>r.bottom+6;})||(e.childNodes.length===1&&e.firstChild.nodeType===3);
   if(spill&&r.width*r.height<W*H*0.5)out.push({kind:'clipped-text',box:box(r),text:txt(e),detail:\`content \${el.scrollWidth}x\${el.scrollHeight} in a \${el.clientWidth}x\${el.clientHeight} box with overflow \${cs.overflowX}/\${cs.overflowY}\`});
  }
 }
 // 2. Interactive elements covering each other (neither contains the other, and the covered one's centre is hidden).
 const inter=visible.filter(e=>e.matches('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=tab]'));
 for(let i=0;i<inter.length&&i<300;i++){const a=inter[i],ra=a.getClientRects()[0]||a.getBoundingClientRect();
  const cx=ra.x+ra.width/2,cy=ra.y+ra.height/2;if(cx<0||cy<0||cx>=W||cy>=H)continue;
  const top=document.elementFromPoint(cx,cy);if(!top||top===a||a.contains(top)||top.contains(a)||pres(top))continue;
  const cover=inter.find(b=>b!==a&&(b===top||b.contains(top)));if(!cover||cover.contains(a)||a.contains(cover))continue;
  const rb=cover.getBoundingClientRect();const ix=Math.max(0,Math.min(ra.right,rb.right)-Math.max(ra.x,rb.x)),iy=Math.max(0,Math.min(ra.bottom,rb.bottom)-Math.max(ra.y,rb.y));
  if(ix*iy<0.25*Math.min(ra.width*ra.height,rb.width*rb.height))continue;
  // A modal/dialog layer over the page is intentional.
  if(cover.closest('[role=dialog],dialog,[aria-modal=true]')||stuck(cover)||stuck(a)||floating(cover))continue;
  if(!txt(a)&&!txt(cover))continue;
  out.push({kind:'overlap',box:box(new DOMRect(Math.min(ra.x,rb.x),Math.min(ra.y,rb.y),Math.max(ra.right,rb.right)-Math.min(ra.x,rb.x),Math.max(ra.bottom,rb.bottom)-Math.min(ra.y,rb.y))),text:txt(a)+' / '+txt(cover),detail:'"'+txt(cover)+'" covers the centre of "'+txt(a)+'"'});
 }
 // 3. Broken images.
 for(const e of visible)if(e.tagName==='IMG'){const im=e;if(im.complete&&im.naturalWidth===0&&(im.currentSrc||im.src)&&!/^data:,?$/.test(im.src))out.push({kind:'broken-image',severe:false,box:box(im.getBoundingClientRect()),text:im.alt||'',detail:'image failed to load: '+String(im.currentSrc||im.src).slice(0,120)});}
 // 4. Page wider than the viewport (sideways scrolling), with the elements that stick out (not inside a scroller).
 // On phones Chrome shrinks an over-wide page to fit (innerWidth grows): compare with the device width too.
 const sw=document.documentElement.scrollWidth,DW=Math.min(W,screen.width||W);
 if(sw>DW+4&&getComputedStyle(document.documentElement).overflowX!=='hidden'&&getComputedStyle(document.body).overflowX!=='hidden'){
  const inScroller=(e)=>{for(let p=e.parentElement;p&&p!==document.body;p=p.parentElement){const o=getComputedStyle(p).overflowX;if(o==='auto'||o==='scroll'||o==='hidden'||o==='clip')return true;}return false;};
  const wide=all.filter(e=>{const r=e.getBoundingClientRect();return r.right>DW+4&&r.width>20&&r.height>2&&getComputedStyle(e).position!=='fixed'&&!inScroller(e);})
   .filter((e,_,arr)=>!arr.some(o=>o!==e&&o.contains(e)));
  const r=wide[0]?.getBoundingClientRect();
  out.push({kind:'horizontal-overflow',severe:sw>DW*1.1,box:(()=>{if(!r)return {x:Math.max(0,DW-60),y:0,width:Math.min(60,DW),height:Math.min(H,80)};const y=Math.max(0,Math.min(H-20,r.y)),x=Math.max(0,Math.min(DW-60,r.x));return {x:Math.round(x),y:Math.round(y),width:Math.round(Math.max(60,Math.min(DW,r.right)-x)),height:Math.round(Math.max(20,Math.min(H-y,r.height)))};})(),text:wide.slice(0,2).map(txt).join(' / '),detail:\`page is \${sw}px wide on a \${DW}px wide screen\${wide.length?'; '+wide.length+' element(s) stick out, e.g. <'+wide[0].tagName.toLowerCase()+'> '+Math.round(wide[0].getBoundingClientRect().width)+'px':''}\`});
 }
 // 5. Text running into other text (leaf text boxes overlapping, neither nested, both drawn on top at some point).
 const leaves=visible.filter(e=>[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim().length>1)).slice(0,400);
 // Compare individual line boxes (Range.getClientRects): a wrapped inline element's bounding box spans whole lines
 // and would "overlap" its neighbours.
 const rects=leaves.map(e=>{const rg=document.createRange();rg.selectNodeContents(e);const lines=[...rg.getClientRects()].filter(r=>r.width>4&&r.height>4);return {e,lines};}).filter(x=>x.lines.length);
 let collisions=0;
 const hit=(a,b)=>{for(const ra of a.lines)for(const rb of b.lines){const ix=Math.min(ra.right,rb.right)-Math.max(ra.x,rb.x),iy=Math.min(ra.bottom,rb.bottom)-Math.max(ra.y,rb.y);if(ix>3&&iy>Math.min(ra.height,rb.height)*0.35)return [ra,rb];}return null;};
 for(let i=0;i<rects.length&&collisions<4;i++)for(let j=i+1;j<rects.length&&collisions<4;j++){const a=rects[i],b=rects[j];
  if(a.e.contains(b.e)||b.e.contains(a.e)||stuck(a.e)||stuck(b.e)||floating(a.e)!==floating(b.e)||!txt(a.e)||!txt(b.e))continue;
  const h=hit(a,b);if(!h)continue;const [ra,rb]=h;
  const px=Math.max(ra.x,rb.x)+(Math.min(ra.right,rb.right)-Math.max(ra.x,rb.x))/2,py=Math.max(ra.y,rb.y)+(Math.min(ra.bottom,rb.bottom)-Math.max(ra.y,rb.y))/2;const t=document.elementFromPoint(px,py);
  if(!t||pres(t))continue;
  // Same visual group (badge on its button, label inside its own control) is not a collision.
  if(a.e.parentElement===b.e.parentElement&&getComputedStyle(a.e).position==='static'&&getComputedStyle(b.e).position==='static')continue;
  collisions++;
  out.push({kind:'text-collision',box:box(new DOMRect(Math.min(ra.x,rb.x),Math.min(ra.y,rb.y),Math.max(ra.right,rb.right)-Math.min(ra.x,rb.x),Math.max(ra.bottom,rb.bottom)-Math.min(ra.y,rb.y))),text:txt(a.e)+' / '+txt(b.e),detail:'"'+txt(a.e).slice(0,40)+'" overlaps "'+txt(b.e).slice(0,40)+'"'});
 }
 return {candidates:out.slice(0,10),signature:{w:W,h:H,scrollWidth:sw,count:visible.length}};})()`;

export const uiFindingSchema = z
  .object({
    kind: z.enum([
      'overlap',
      'clipped-text',
      'broken-image',
      'horizontal-overflow',
      'text-collision',
      'other-visual',
    ]),
    description: z.string().min(1).max(300),
    affectedControl: z.string().min(1).max(150),
    bbox: z
      .object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .strict(),
    evidence: z.string().min(1).max(300),
    severity: z.enum(['minor', 'major']),
    impact: z
      .object({
        requestedWorkflow: z.enum(['no-visible-risk', 'at-risk', 'uncertain']),
        requirementIds: z.array(z.string()).max(20),
      })
      .strict(),
    fromCandidate: z.number().int().min(-1).max(9),
  })
  .strict();
