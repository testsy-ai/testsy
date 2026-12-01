/** Planted defects and clean look-alikes for the in-page UI checks. */
export const UI_FIXTURES: Record<
  string,
  { html: string; mobile?: boolean; expect: string | null }
> = {
  overlap: {
    expect: 'overlap',
    html: `<div style="position:relative;padding:20px"><button style="width:160px;height:40px">Add to cart</button><button style="position:absolute;left:60px;top:22px;width:160px;height:40px">Save for later</button></div>`,
  },
  clipped: {
    expect: 'clipped-text',
    html: `<div style="padding:20px"><div style="width:120px;height:22px;overflow:hidden;white-space:nowrap;border:1px solid #ccc">Ergonomic office chair with lumbar support</div></div>`,
  },
  sideways: {
    expect: 'horizontal-overflow',
    mobile: true,
    html: `<h1>Orders</h1><table style="width:900px;border:1px solid"><tr><td>Order 1</td><td>Shipped</td><td>$20</td></tr></table>`,
  },
  brokenImage: {
    expect: 'broken-image',
    html: `<div style="padding:20px"><img src="/missing.png" width="120" height="90" alt="Product photo"><p>Desk lamp</p></div>`,
  },
  textCollision: {
    expect: 'text-collision',
    html: `<div style="padding:20px;width:500px"><h2 style="margin:0;font-size:28px">Quarterly summary report</h2><p style="position:relative;top:-26px;margin:0;font-size:18px">Revenue grew in every region this quarter</p></div>`,
  },
  ellipsis: {
    expect: null,
    html: `<div style="padding:20px"><div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Ergonomic office chair with lumbar support</div></div>`,
  },
  modal: {
    expect: null,
    html: `<button style="margin:20px">Open settings</button><button>Delete</button><div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><div style="background:#fff;margin:10px 20px;padding:20px;width:300px"><p>Confirm?</p><button>OK</button><button>Cancel</button></div></div>`,
  },
  carousel: {
    expect: null,
    mobile: true,
    html: `<h1>Picks</h1><div style="display:flex;overflow-x:auto;gap:8px">${Array.from({ length: 8 }, (_, i) => `<a href="#" style="flex:0 0 160px;height:100px;background:#eee;display:block">Item ${i + 1}</a>`).join('')}</div>`,
  },
  stickyScrolled: {
    expect: null,
    html: `<header style="position:sticky;top:0;background:#fff;height:60px;z-index:2"><a href="#">Home</a> <a href="#">Shop</a></header>${Array.from({ length: 40 }, (_, i) => `<p><a href="#">Link ${i}</a> some text line ${i}</p>`).join('')}<script>scrollTo(0,300)</script>`,
  },
  datepicker: {
    expect: null,
    html: `<form style="padding:20px;position:relative"><label style="display:block">Check-in <input value="Sun 15 Nov"></label><label style="display:block;margin-top:8px">Room type <select><option>Double</option></select></label><label style="display:block;margin-top:8px">Number of guests <input value="2"></label><div style="position:absolute;top:44px;left:20px;z-index:10;background:#fff;border:1px solid #999;padding:8px;width:260px"><b>November 2026</b><div>Sun Mon Tue Wed Thu Fri Sat</div><div>1 2 3 4 5 6 7</div><div>8 9 10 11 12 13 14</div><button type=button>15</button></div></form>`,
  },
  normal: {
    expect: null,
    html: `<main style="padding:20px;max-width:600px"><h1>Checkout</h1><p>Review your order.</p><button style="position:relative;padding:8px 16px">Cart <span style="position:absolute;top:-6px;right:-6px;background:red;color:#fff;border-radius:8px;font-size:11px;padding:0 4px">2</span></button><label>Email <input></label><select><option>Standard</option></select></main>`,
  },
};

export const fixturePage = (name: string) => {
  const f = UI_FIXTURES[name];
  return f
    ? `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><body style="margin:0;font:16px sans-serif">${f.html}`
    : null;
};
