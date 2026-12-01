#!/usr/bin/env python3
"""Generate the QA file library (fixtures/qa-files): synthetic photos, videos, audio, CSVs, documents and
deliberately bad files for upload tests. Everything is synthetic (no real people or personal data: emails use
example.com, phones the 0491 570 xxx fictitious range). Deterministic (fixed seeds).

Needs: Python 3 with Pillow, numpy, reportlab, openpyxl, python-docx, python-pptx; ffmpeg with libx264, libvpx-vp9,
libopus, libmp3lame. usage: python3 scripts/qa-files-gen.py [out-dir]   (default fixtures/qa-files)
"""
import csv, io, json, os, random, subprocess, sys, zipfile, hashlib, shutil
import numpy as np
from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1] if len(sys.argv) > 1 else 'fixtures/qa-files'
os.makedirs(OUT, exist_ok=True)
LIB = []
rng = np.random.default_rng(7)
random.seed(7)


def add(name, kind, description, use, **props):
    path = os.path.join(OUT, name)
    data = open(path, 'rb').read()
    LIB.append({'name': name, 'kind': kind, 'description': description, 'use': use,
                'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), **props})


def font(size):
    for p in ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def landscape(w, h, seed=1, label='QA AI sample photo'):
    """A photo-like synthetic landscape: sky gradient, sun, layered hills, lake, grain."""
    r = np.random.default_rng(seed)
    y = np.linspace(0, 1, h)[:, None]
    x = np.linspace(0, 1, w)[None, :]
    sky = np.stack([90 + 120 * y, 150 + 70 * y, 230 - 30 * y], -1) * np.ones((h, w, 1))
    img = sky.copy()
    sx, sy, sr = 0.72, 0.22, 0.06
    d = np.sqrt(((x - sx) * w / h) ** 2 + (y - sy) ** 2)
    glow = np.clip(1 - d / (sr * 4), 0, 1)[..., None]
    img = img * (1 - glow * 0.5) + np.array([255, 230, 170]) * glow * 0.5
    img[d < sr] = [255, 244, 210]
    for i, (base, amp, col) in enumerate([(0.55, 0.10, (70, 105, 140)), (0.63, 0.08, (55, 120, 80)), (0.72, 0.06, (40, 95, 55))]):
        ph = r.uniform(0, 6)
        ridge = base + amp * (np.sin(x * (6 + 3 * i) + ph) * 0.6 + np.sin(x * (17 + i) + ph * 2) * 0.25 + np.sin(x * 41 + ph) * 0.08)
        m = (y > ridge)
        img[np.broadcast_to(m, (h, w))] = col
    lake = (y > 0.82)
    lake_col = np.stack([60 + 40 * y, 110 + 40 * y, 170 + 20 * y], -1) * np.ones((h, w, 1))
    img = np.where(np.broadcast_to(lake[..., None], (h, w, 3)), lake_col, img)
    img = img + r.normal(0, 6, (h, w, 3))
    im = Image.fromarray(np.clip(img, 0, 255).astype('uint8'))
    if label:
        dr = ImageDraw.Draw(im)
        dr.text((int(w * 0.03), int(h * 0.93)), label, fill=(255, 255, 255), font=font(max(12, h // 40)))
    return im


def exif_bytes(im, gps=False, orientation=None, model='Synthetic One'):
    ex = Image.Exif()
    ex[0x010F] = 'QA Camera Co'
    ex[0x0110] = model
    ex[0x0131] = 'QA AI file library'
    ex[0x0132] = '2026:10:01 09:30:00'
    if orientation:
        ex[0x0112] = orientation
    sub = ex.get_ifd(0x8769)
    sub[0x9003] = '2026:10:01 09:30:00'
    if gps:
        g = ex.get_ifd(0x8825)
        g[1] = 'S'; g[2] = (33.0, 51.0, 24.5)
        g[3] = 'E'; g[4] = (151.0, 12.0, 55.1)
        g[5] = 0; g[6] = 12.0
    return ex.tobytes()


# ---------------------------------------------------------------- images
im = landscape(1600, 1067, 1)
im.save(f'{OUT}/photo-landscape.jpg', quality=88, exif=exif_bytes(im))
add('photo-landscape.jpg', 'image', 'Landscape photo (synthetic), 1600x1067 JPEG with camera EXIF (no GPS).', ['upload', 'photo'], width=1600, height=1067)
im = landscape(1200, 800, 2)
im.save(f'{OUT}/photo-with-gps.jpg', quality=88, exif=exif_bytes(im, gps=True))
add('photo-with-gps.jpg', 'image', 'Photo with EXIF GPS location (Sydney Harbour, synthetic) for metadata-stripping/privacy tests.', ['upload', 'photo', 'metadata'], width=1200, height=800, gps=True)
im = landscape(1080, 1350, 3)
im.save(f'{OUT}/photo-portrait.jpg', quality=88, exif=exif_bytes(im))
add('photo-portrait.jpg', 'image', 'Portrait-orientation photo 1080x1350 JPEG.', ['upload', 'photo'], width=1080, height=1350)
im = landscape(1200, 900, 4, 'QA AI rotated sample')
im.save(f'{OUT}/photo-exif-rotated.jpg', quality=88, exif=exif_bytes(im, orientation=6))
add('photo-exif-rotated.jpg', 'image', 'Stored 1200x900 with EXIF Orientation=6: should DISPLAY as portrait 900x1200 (orientation-handling tests).', ['upload', 'photo', 'edge-case'], width=1200, height=900, displayWidth=900, displayHeight=1200)
im = landscape(4000, 3000, 5)
im.save(f'{OUT}/photo-12mp.jpg', quality=92, exif=exif_bytes(im, model='Synthetic Pro'))
add('photo-12mp.jpg', 'image', 'Full-resolution 12-megapixel camera photo 4000x3000 JPEG (a few MB).', ['upload', 'photo', 'large'], width=4000, height=3000)
# avatar / logo / formats
av = Image.new('RGB', (512, 512), (52, 120, 200))
d = ImageDraw.Draw(av)
d.ellipse((156, 96, 356, 296), fill=(250, 220, 190))
d.ellipse((76, 300, 436, 640), fill=(250, 220, 190))
d.text((150, 20), 'QA avatar', fill='white', font=font(36))
av.save(f'{OUT}/avatar-square.png')
add('avatar-square.png', 'image', 'Square 512x512 PNG avatar (abstract figure, not a real person) for profile-picture uploads.', ['upload', 'avatar'], width=512, height=512)
lg = Image.new('RGBA', (600, 300), (0, 0, 0, 0))
d = ImageDraw.Draw(lg)
d.rounded_rectangle((10, 10, 590, 290), 40, fill=(230, 80, 60, 255))
d.text((60, 100), 'QA Logo', fill=(255, 255, 255, 255), font=font(90))
lg.save(f'{OUT}/logo-transparent.png')
add('logo-transparent.png', 'image', '600x300 PNG logo with a transparent background (alpha channel).', ['upload', 'logo'], width=600, height=300, alpha=True)
landscape(1200, 800, 6).save(f'{OUT}/photo.webp', quality=85)
add('photo.webp', 'image', 'WebP photo 1200x800.', ['upload', 'photo'], width=1200, height=800)
frames = []
for i in range(6):
    f = Image.new('RGB', (240, 160), (30 + i * 30, 90, 200 - i * 25))
    ImageDraw.Draw(f).text((70, 60), f'frame {i + 1}', fill='white', font=font(24))
    frames.append(f)
frames[0].save(f'{OUT}/animation.gif', save_all=True, append_images=frames[1:], duration=300, loop=0)
add('animation.gif', 'image', 'Animated GIF, 6 frames, 240x160.', ['upload', 'image'], width=240, height=160, frames=6)
open(f'{OUT}/vector.svg', 'w').write('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200">'
                                     '<rect x="10" y="10" width="380" height="180" rx="24" fill="#2b6cb0"/>'
                                     '<circle cx="90" cy="100" r="50" fill="#f6e05e"/>'
                                     '<text x="160" y="115" font-family="sans-serif" font-size="40" fill="#fff">QA SVG</text></svg>')
add('vector.svg', 'image', 'SVG vector graphic 400x200.', ['upload', 'image'], width=400, height=200)
landscape(800, 600, 8, 'QA scan').convert('L').save(f'{OUT}/scan.tiff', compression='tiff_lzw')
add('scan.tiff', 'image', 'Greyscale TIFF 800x600 (formats many sites reject).', ['upload', 'image', 'edge-case'], width=800, height=600)
Image.new('RGB', (8000, 8000), (200, 200, 200)).save(f'{OUT}/huge-8000x8000.png', optimize=True)
add('huge-8000x8000.png', 'image', '8000x8000 px PNG, small file but very large dimensions (dimension-limit tests).', ['upload', 'edge-case'], width=8000, height=8000)

# ---------------------------------------------------------------- video / audio (ffmpeg)
def ff(*args):
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', *args], check=True)

counter = "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:text='QA video %{pts\\:hms}':x=40:y=40:fontsize={fs}:fontcolor=white:box=1:boxcolor=black@0.5"
ff('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
   '-vf', counter.replace('{fs}', '48'), '-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-crf', '30', '-c:a', 'aac', '-b:a', '64k',
   '-movflags', '+faststart', f'{OUT}/video-h264.mp4')
add('video-h264.mp4', 'video', '5 s MP4 (H.264 video 1280x720 30 fps + AAC 440 Hz tone) with an on-screen running timestamp.', ['upload', 'video'], width=1280, height=720, durationS=5)
ff('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=5',
   '-vf', counter.replace('{fs}', '48'), '-c:v', 'libvpx-vp9', '-b:v', '600k', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-b:a', '48k', f'{OUT}/video-vp9.webm')
add('video-vp9.webm', 'video', '5 s WebM (VP9 1280x720 + Opus) with an on-screen running timestamp.', ['upload', 'video'], width=1280, height=720, durationS=5)
ff('-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=3',
   '-vf', counter.replace('{fs}', '40'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', f'{OUT}/video-portrait.mp4')
add('video-portrait.mp4', 'video', '3 s vertical MP4 720x1280 (stories/reels uploads).', ['upload', 'video'], width=720, height=1280, durationS=3)
ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '30', '-an', f'{OUT}/video.mov')
add('video.mov', 'video', '3 s QuickTime MOV (H.264 640x360, no audio).', ['upload', 'video'], width=640, height=360, durationS=3)
open(f'{OUT}/captions-en.vtt', 'w').write('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello from the QA video.\n\n00:00:02.000 --> 00:00:05.000\nThe counter shows elapsed time.\n')
add('captions-en.vtt', 'text', 'WebVTT English captions matching video-h264.mp4 (2 cues).', ['upload', 'captions'])
ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=554:duration=5', '-filter_complex', 'amix=inputs=2', '-c:a', 'libmp3lame', '-b:a', '96k',
   '-metadata', 'title=QA Tone', '-metadata', 'artist=QA AI', f'{OUT}/audio.mp3')
add('audio.mp3', 'audio', '5 s MP3 (two-tone chord), ID3 title "QA Tone".', ['upload', 'audio'], durationS=5)
ff('-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'pcm_s16le', '-ar', '44100', f'{OUT}/audio.wav')
add('audio.wav', 'audio', '3 s WAV (PCM 16-bit 44.1 kHz).', ['upload', 'audio'], durationS=3)
ff('-f', 'lavfi', '-i', 'sine=frequency=392:duration=4', '-c:a', 'aac', '-b:a', '64k', f'{OUT}/voice-note.m4a')
add('voice-note.m4a', 'audio', '4 s M4A (AAC) voice-note style clip.', ['upload', 'audio'], durationS=4)

# ---------------------------------------------------------------- CSV / data
FIRST = ['Alex', 'Sam', 'Jordan', 'Taylor', 'Casey', 'Riley', 'Morgan', 'Jamie', 'Avery', 'Quinn', 'Harper', 'Rowan', 'Emerson', 'Finley', 'Skyler']
LAST = ['Example', 'Sample', 'Tester', 'Demo', 'Mock', 'Placeholder', 'Fixture', 'Dummy', 'Specimen', 'Prototype']
CITIES = ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Adelaide', 'Hobart', 'Canberra', 'Darwin']


def contacts(n, seed=1):
    r = random.Random(seed)
    rows = []
    for i in range(n):
        f, l = r.choice(FIRST), r.choice(LAST)
        rows.append([i + 1, f, l, f'{f.lower()}.{l.lower()}{i + 1}@example.com', f'0491 570 {100 + i % 900:03d}', r.choice(CITIES), f'2026-{1 + i % 9:02d}-{1 + i % 28:02d}'])
    return ['id', 'first_name', 'last_name', 'email', 'phone', 'city', 'signup_date'], rows


def write_csv(name, header, rows, **kw):
    enc = kw.pop('encoding', 'utf-8')
    with open(f'{OUT}/{name}', 'w', newline='', encoding=enc) as fh:
        w = csv.writer(fh, **kw)
        w.writerow(header)
        w.writerows(rows)


h, rows = contacts(25)
write_csv('contacts.csv', h, rows)
add('contacts.csv', 'csv', '25 synthetic contacts: id, first_name, last_name, email (@example.com), phone, city, signup_date. Comma-separated UTF-8.', ['upload', 'import'], rows=25, columns=h)
write_csv('contacts.tsv', h, rows, delimiter='\t')
add('contacts.tsv', 'csv', 'The same 25 contacts as tab-separated values.', ['upload', 'import'], rows=25, columns=h, delimiter='tab')
h2, rows2 = contacts(1000, 2)
write_csv('contacts-1000.csv', h2, rows2)
add('contacts-1000.csv', 'csv', '1000 synthetic contacts (same columns) for bulk-import and pagination tests.', ['upload', 'import', 'large'], rows=1000, columns=h2)
r = random.Random(3)
cats = ['Chargers', 'Cables', 'Headphones', 'Keyboards', 'Monitors']
prods = [[f'SKU-{1000 + i}', f'{r.choice(["Basic", "Pro", "Ultra", "Mini"])} {r.choice(cats)[:-1]} {i + 1}', r.choice(cats), f'{r.uniform(4, 400):.2f}', r.randint(0, 250)] for i in range(50)]
write_csv('products.csv', ['sku', 'name', 'category', 'price', 'stock'], prods)
add('products.csv', 'csv', '50 synthetic products: sku, name, category, price (dot decimal), stock.', ['upload', 'import'], rows=50, columns=['sku', 'name', 'category', 'price', 'stock'])
write_csv('products-semicolon.csv', ['sku', 'name', 'category', 'price', 'stock'], [[p[0], p[1], p[2], p[3].replace('.', ','), p[4]] for p in prods[:20]], delimiter=';')
add('products-semicolon.csv', 'csv', '20 products, semicolon-separated with decimal commas (European Excel export).', ['upload', 'import', 'edge-case'], rows=20, delimiter=';')
uni = [[1, 'José', 'Müller', 'jose.muller@example.com', 'São Paulo', 'Café ☕ order, "large"'],
       [2, '美咲', '佐藤', 'misaki.sato@example.com', '東京', 'Multi-line\nnote'],
       [3, 'Zoë', "O'Brien", 'zoe.obrien@example.com', 'Dublin', 'Comma, inside quotes'],
       [4, 'Ελένη', 'Παπαδοπούλου', 'eleni@example.com', 'Αθήνα', 'Emoji 🎉 test'],
       [5, 'Ahmed', 'Al-Sayed', 'ahmed@example.com', 'القاهرة', 'Right-to-left text']]
with open(f'{OUT}/contacts-unicode.csv', 'w', newline='', encoding='utf-8-sig') as fh:
    w = csv.writer(fh)
    w.writerow(['id', 'first_name', 'last_name', 'email', 'city', 'note'])
    w.writerows(uni)
add('contacts-unicode.csv', 'csv', '5 rows with accents, CJK, Greek, Arabic, emoji, quoted commas and a multi-line field; UTF-8 with BOM.', ['upload', 'import', 'edge-case'], rows=5, bom=True)
with open(f'{OUT}/invalid-columns.csv', 'w') as fh:
    fh.write('id,first_name,last_name,email\n1,Alex,Example,alex@example.com\n2,Sam,Sample\n3,Jordan,Tester,jordan@example.com,EXTRA,COLUMNS\n4,Taylor,Demo,not-an-email\n5,"Unclosed,quote,casey@example.com\n')
add('invalid-columns.csv', 'csv', 'Malformed contacts CSV (id, first_name, last_name, email): a row with a missing column, one with extra columns, an invalid email and an unclosed quote (import validation tests).', ['upload', 'negative'])
open(f'{OUT}/headers-only.csv', 'w').write('id,first_name,last_name,email\n')
add('headers-only.csv', 'csv', 'CSV with a header row and no data rows.', ['upload', 'negative'], rows=0)
json.dump({'generatedBy': 'QA AI file library', 'products': [{'sku': p[0], 'name': p[1], 'price': float(p[3]), 'stock': p[4]} for p in prods[:10]]},
          open(f'{OUT}/data.json', 'w'), indent=2)
add('data.json', 'json', 'JSON object with 10 products (sku, name, price, stock).', ['upload', 'import'])
open(f'{OUT}/data.xml', 'w').write('<?xml version="1.0" encoding="UTF-8"?>\n<products>\n' + ''.join(
    f'  <product sku="{p[0]}"><name>{p[1]}</name><price currency="AUD">{p[3]}</price></product>\n' for p in prods[:10]) + '</products>\n')
add('data.xml', 'xml', 'XML with 10 products.', ['upload', 'import'])

# ---------------------------------------------------------------- documents
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdfcanvas


def invoice_pdf(path, pages=2, title='Invoice INV-1001'):
    c = pdfcanvas.Canvas(path, pagesize=A4)
    c.setTitle(title); c.setAuthor('QA AI file library'); c.setSubject('Synthetic test document')
    W, H = A4
    for p in range(pages):
        c.setFont('Helvetica-Bold', 22); c.drawString(50, H - 70, title if p == 0 else f'{title} (continued)')
        c.setFont('Helvetica', 11)
        c.drawString(50, H - 100, 'Bill to: Alex Example, 1 Sample Street, Sydney NSW 2000 (synthetic)')
        c.drawString(50, H - 116, 'Date: 2026-10-01    Due: 2026-10-31')
        y = H - 160
        c.setFont('Helvetica-Bold', 11)
        for x, t in [(50, 'Item'), (330, 'Qty'), (400, 'Unit'), (480, 'Amount')]:
            c.drawString(x, y, t)
        c.setFont('Helvetica', 11)
        items = [('USB-C charger 30W', 2, 29.95), ('Braided cable 1m', 3, 12.50), ('Travel adapter', 1, 24.00)] if p == 0 else [('Extended warranty', 1, 15.00)]
        for name, q, u in items:
            y -= 18
            c.drawString(50, y, name); c.drawString(330, y, str(q)); c.drawString(400, y, f'${u:.2f}'); c.drawString(480, y, f'${q * u:.2f}')
        if p == pages - 1:
            y -= 40
            c.setFont('Helvetica-Bold', 12); c.drawString(400, y, 'Total: $160.35')
        c.setFont('Helvetica', 9); c.drawString(50, 40, f'Page {p + 1} of {pages}')
        c.showPage()
    c.save()


invoice_pdf(f'{OUT}/document.pdf')
add('document.pdf', 'pdf', '2-page A4 PDF invoice "INV-1001" with selectable text (items, total $160.35).', ['upload', 'document'], pages=2)
shutil.copy(f'{OUT}/document.pdf', f'{OUT}/résumé-日本語.pdf')
add('résumé-日本語.pdf', 'pdf', 'Same PDF with a Unicode file name (accents + Japanese) for file-name handling tests.', ['upload', 'edge-case'], pages=2)
c = pdfcanvas.Canvas(f'{OUT}/scanned-document.pdf', pagesize=A4)
tmpimg = f'{OUT}/.scan.jpg'
sc = Image.new('L', (1240, 1754), 245)
ImageDraw.Draw(sc).text((120, 150), 'Scanned letter (image only, no text layer)', fill=30, font=font(40))
sc.save(tmpimg, quality=70)
c.drawImage(tmpimg, 0, 0, *A4); c.showPage(); c.save(); os.remove(tmpimg)
add('scanned-document.pdf', 'pdf', '1-page PDF that is only a scanned image: no extractable text (OCR / text-layer tests).', ['upload', 'document', 'edge-case'], pages=1)
import docx
dd = docx.Document()
dd.core_properties.author = 'QA AI file library'; dd.core_properties.title = 'Resume - Alex Example'
dd.add_heading('Alex Example', 0)
dd.add_paragraph('Software Tester · Sydney NSW · alex.example@example.com · 0491 570 156 (all synthetic)')
dd.add_heading('Experience', 1)
dd.add_paragraph('QA Analyst, Sample Corp (2023–2026): wrote automated web tests; owned release checks.')
dd.add_heading('Skills', 1)
for s in ['Test planning', 'Playwright', 'Accessibility review']:
    dd.add_paragraph(s, style='List Bullet')
dd.save(f'{OUT}/resume.docx')
add('resume.docx', 'docx', 'Word resume for a fictional "Alex Example" (job-application uploads).', ['upload', 'document'])
import pptx
pr = pptx.Presentation()
for i, (t, b) in enumerate([('QA Deck', 'Synthetic presentation'), ('Results', '18 of 21 sites passed'), ('Next steps', 'Files and media support')]):
    s = pr.slides.add_slide(pr.slide_layouts[1])
    s.shapes.title.text = t; s.placeholders[1].text = b
pr.save(f'{OUT}/slides.pptx')
add('slides.pptx', 'pptx', '3-slide PowerPoint deck.', ['upload', 'document'], slides=3)
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active; ws.title = 'Products'
ws.append(['sku', 'name', 'category', 'price', 'stock'])
for p in prods[:20]:
    ws.append([p[0], p[1], p[2], float(p[3]), p[4]])
s2 = wb.create_sheet('Summary')
s2.append(['metric', 'value']); s2.append(['products', 20]); s2.append(['total stock', '=SUM(Products!E2:E21)'])
wb.save(f'{OUT}/spreadsheet.xlsx')
add('spreadsheet.xlsx', 'xlsx', 'Excel workbook: sheet "Products" (20 rows) and "Summary" with a SUM formula.', ['upload', 'import'], sheets=['Products', 'Summary'], rows=20)
open(f'{OUT}/notes.txt', 'w', encoding='utf-8').write('QA AI sample notes\nLine 2 with accents: café, naïve, Zoë\nLine 3 with emoji: ✅ 🚀\n')
add('notes.txt', 'text', 'Short UTF-8 text file with accents and emoji.', ['upload', 'text'])
open(f'{OUT}/event.ics', 'w').write('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//QA AI//File library//EN\r\nBEGIN:VEVENT\r\nUID:qa-1001@example.com\r\nDTSTAMP:20261001T000000Z\r\n'
                                    'DTSTART:20261120T090000Z\r\nDTEND:20261120T100000Z\r\nSUMMARY:QA review meeting\r\nLOCATION:Sydney\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')
add('event.ics', 'calendar', 'iCalendar file with one event "QA review meeting" on 2026-11-20 09:00 UTC.', ['upload', 'calendar'])
open(f'{OUT}/contact.vcf', 'w').write('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Alex Example\r\nEMAIL:alex.example@example.com\r\nTEL:0491 570 156\r\nEND:VCARD\r\n')
add('contact.vcf', 'contact', 'vCard for the fictional "Alex Example".', ['upload', 'contact'])
with zipfile.ZipFile(f'{OUT}/archive.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(f'{OUT}/contacts.csv', 'data/contacts.csv'); z.write(f'{OUT}/avatar-square.png', 'images/avatar-square.png'); z.write(f'{OUT}/notes.txt', 'notes.txt')
add('archive.zip', 'zip', 'ZIP with data/contacts.csv, images/avatar-square.png and notes.txt.', ['upload', 'archive'], entries=3)

# ---------------------------------------------------------------- deliberately bad files (negative tests)
open(f'{OUT}/empty.txt', 'wb').close()
add('empty.txt', 'text', 'Empty file (0 bytes).', ['upload', 'negative'])
good = open(f'{OUT}/photo-landscape.jpg', 'rb').read()
open(f'{OUT}/corrupt-image.jpg', 'wb').write(good[:len(good) // 3])
add('corrupt-image.jpg', 'image', 'Truncated JPEG (first third of a real photo): an image decoder should reject it.', ['upload', 'negative'])
open(f'{OUT}/not-an-image.jpg', 'w').write('This is plain text pretending to be a JPEG image.\n')
add('not-an-image.jpg', 'text', 'Plain text with a .jpg extension (content-type validation tests).', ['upload', 'negative'])
open(f'{OUT}/fake-document.pdf', 'w').write('<html><body><h1>Not a PDF</h1></body></html>\n')
add('fake-document.pdf', 'html', 'HTML with a .pdf extension (content-type validation tests).', ['upload', 'negative'])
open(f'{OUT}/disallowed-type.exe', 'w').write('Harmless text file named .exe for file-type restriction tests. It is not a program.\n')
add('disallowed-type.exe', 'text', 'Harmless text file with an .exe extension (blocked-file-type tests). Not executable.', ['upload', 'negative'])
long_name = 'a-very-long-file-name-' + 'x' * 170 + '.txt'
open(f'{OUT}/{long_name}', 'w').write('Long file name test.\n')
add(long_name, 'text', '200-character file name (file-name length handling).', ['upload', 'edge-case'])

# Files the engine generates on first use (too large for the repository).
GENERATED = [
    {'name': 'large-photo-25mb.jpg', 'kind': 'image', 'description': 'About 25 MB JPEG (6000x4000 noise) for upload size-limit tests. Generated on first use.', 'use': ['upload', 'negative', 'large'], 'generate': {'type': 'noise-jpeg', 'width': 6000, 'height': 4000, 'quality': 97}},
    {'name': 'large-document-30mb.pdf', 'kind': 'pdf', 'description': 'About 30 MB one-page PDF (embedded noise image) for document size-limit tests. Generated on first use.', 'use': ['upload', 'negative', 'large'], 'generate': {'type': 'noise-pdf', 'width': 6500, 'height': 4600, 'quality': 97}},
    {'name': 'contacts-100k.csv', 'kind': 'csv', 'description': '100,000 synthetic contacts (about 8 MB) for large-import tests. Generated on first use.', 'use': ['upload', 'import', 'large'], 'generate': {'type': 'contacts-csv', 'rows': 100000}},
]
LIB.sort(key=lambda e: (e['use'][1] if len(e['use']) > 1 else '', e['name']))
json.dump({'schema': 'qa-files/1', 'note': 'All content is synthetic. Regenerate with scripts/qa-files-gen.py.', 'files': LIB, 'generated': GENERATED},
          open(f'{OUT}/library.json', 'w', encoding='utf-8'), indent=1, ensure_ascii=False)
print(len(LIB), 'files,', sum(e['bytes'] for e in LIB) // 1024, 'KiB')
