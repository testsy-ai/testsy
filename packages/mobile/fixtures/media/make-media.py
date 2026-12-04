# Sample media for the device packs (run from this folder: python3 make-media.py; needs Pillow, reportlab, ffmpeg).
# Everything is synthetic: drawn text and shapes, a test-pattern video, a generated PDF. The Live Photo pair is
# stamped with a shared content identifier on the Mac (make-live-photo.swift), which simctl addmedia needs.
import datetime, subprocess
from PIL import Image, ImageDraw, ImageFont
FONT = '/usr/share/fonts/truetype/lato/Lato-Medium.ttf'
def font(n): return ImageFont.truetype(FONT, n)

# A receipt photo: printed text for Live Text, Visual Look Up and Preview's text selection.
im = Image.new('RGB', (1200, 1600), (238, 236, 230)); d = ImageDraw.Draw(im)
d.rectangle([220, 120, 980, 1480], fill=(255, 255, 255), outline=(200, 200, 200), width=4)
y = 180
for line, size in [('QA CORNER CAFE', 64), ('12 George St, Sydney NSW', 34), ('Tel 02 5550 1234', 34), ('', 30), ('Flat white       4.80', 44), ('Banana bread     5.50', 44), ('Sparkling water  3.90', 44), ('', 30), ('TOTAL          $14.20', 56), ('', 30), ('Paid by card **** 0000', 34), ('Thank you!  qa.example.com', 34)]:
    if line: d.text((270, y), line, font=font(size), fill=(20, 20, 20))
    y += size + 30
im.save('qa-receipt.jpg', quality=88)

# Geotagged photos taken on different days: Places, Trips and Memories need location and dates.
def geo(name, colour, label, lat, lon, when):
    im = Image.new('RGB', (1600, 1200), colour); d = ImageDraw.Draw(im)
    d.ellipse([500, 250, 1100, 850], fill=tuple(min(255, c + 60) for c in colour)); d.text((80, 1040), label, font=font(72), fill=(255, 255, 255))
    ex = Image.Exif(); ex[0x0110] = 'QA Camera'; ex[0x0132] = when.strftime('%Y:%m:%d %H:%M:%S')
    sub = ex.get_ifd(0x8769); sub[0x9003] = when.strftime('%Y:%m:%d %H:%M:%S'); sub[0x9004] = sub[0x9003]
    g = ex.get_ifd(0x8825)
    def dms(v):
        from PIL.TiffImagePlugin import IFDRational as R
        v = abs(v); dd = int(v); mm = int((v - dd) * 60); ss = round(((v - dd) * 60 - mm) * 60 * 100); return (R(dd, 1), R(mm, 1), R(ss, 100))
    g[1] = 'S' if lat < 0 else 'N'; g[2] = dms(lat); g[3] = 'W' if lon < 0 else 'E'; g[4] = dms(lon)
    im.save(name, quality=85, exif=ex)
day = datetime.datetime(2026, 9, 12, 10, 0)
geo('qa-trip-sydney-1.jpg', (30, 90, 160), 'Circular Quay', -33.8615, 151.2108, day)
geo('qa-trip-sydney-2.jpg', (40, 120, 90), 'Botanic Garden', -33.8642, 151.2166, day + datetime.timedelta(hours=3))
geo('qa-trip-sydney-3.jpg', (150, 80, 40), 'Bondi Beach', -33.8915, 151.2767, day + datetime.timedelta(days=1, hours=2))
geo('qa-trip-melbourne-1.jpg', (110, 60, 140), 'Federation Square', -37.8180, 144.9691, day + datetime.timedelta(days=5))
geo('qa-trip-melbourne-2.jpg', (60, 60, 60), 'Flinders St', -37.8183, 144.9671, day + datetime.timedelta(days=5, hours=4))

# A plain picture for Preview (image editing, markup).
im = Image.new('RGB', (1200, 900), (250, 250, 250)); d = ImageDraw.Draw(im)
for i, c in enumerate([(230, 80, 70), (250, 190, 40), (70, 170, 90), (60, 120, 220)]): d.rectangle([80 + i * 270, 200, 300 + i * 270, 700], fill=c)
d.text((80, 760), 'QA picture for Preview', font=font(56), fill=(30, 30, 30)); im.save('qa-picture.png')

# A short video (test pattern + tone) for Trim / Save frame, and the Live Photo source pair (a 3 s clip and its key frame).
ff = ['ffmpeg', '-y', '-loglevel', 'error']
subprocess.run(ff + ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
                     '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart', 'qa-clip.mp4'], check=True)
subprocess.run(ff + ['-f', 'lavfi', '-i', 'mandelbrot=size=720x960:rate=30', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '30', '-an', 'qa-live-src.mov'], check=True)
subprocess.run(ff + ['-ss', '1.5', '-i', 'qa-live-src.mov', '-frames:v', '1', '-q:v', '3', 'qa-live-src.jpg'], check=True)

# A 3-page PDF with a form (text fields, a checkbox) and a signature line: Preview's fill / sign / pages / lock / export.
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
c = canvas.Canvas('qa-form.pdf', pagesize=A4); W, H = A4
c.setTitle('QA Form'); c.setFont('Helvetica-Bold', 22); c.drawString(60, H - 80, 'QA Sign-up Form'); c.setFont('Helvetica', 12)
c.drawString(60, H - 130, 'Full name'); c.acroForm.textfield(name='full_name', x=160, y=H - 140, width=320, height=22)
c.drawString(60, H - 180, 'Email'); c.acroForm.textfield(name='email', x=160, y=H - 190, width=320, height=22)
c.drawString(60, H - 230, 'Phone'); c.acroForm.textfield(name='phone', x=160, y=H - 240, width=200, height=22)
c.acroForm.checkbox(name='agree', x=60, y=H - 290, size=16); c.drawString(84, H - 286, 'I agree to the QA terms')
c.drawString(60, H - 360, 'Signature'); c.line(160, H - 362, 480, H - 362)
c.drawString(60, 60, 'Page 1 of 3'); c.showPage()
for p in (2, 3):
    c.setFont('Helvetica-Bold', 20); c.drawString(60, H - 80, f'QA Terms — part {p - 1}'); c.setFont('Helvetica', 12)
    for i in range(30): c.drawString(60, H - 120 - i * 20, f'{p - 1}.{i + 1}  Sample clause text for page thumbnails, search and text selection.')
    c.drawString(60, 60, f'Page {p} of 3'); c.showPage()
c.save()

# Contacts to import from Files (one duplicates a seeded contact so Contacts offers to merge).
open('qa-contacts.vcf', 'w').write(''.join(
    f'BEGIN:VCARD\r\nVERSION:3.0\r\nN:{l};{f};;;\r\nFN:{f} {l}\r\nTEL;TYPE=CELL:{t}\r\nEMAIL:{e}\r\nEND:VCARD\r\n'
    for f, l, t, e in [('Quinn', 'Avery', '+61 400 000 101', 'quinn.avery@qa.example.com'), ('Robin', 'Blake', '+61 400 000 102', 'robin.blake@qa.example.com'),
                       ('Quinn', 'Avery', '+61 400 000 101', 'quinn.avery@qa.example.com')]))

# Contact lists for CSV imports (synthetic: example.com emails, the 0491 570 xxx fictitious mobile range).
FIRST = ['Ada', 'Ben', 'Chloe', 'Dev', 'Ella', 'Finn', 'Grace', 'Hugo', 'Isla', 'Jack', 'Kai', 'Lena', 'Max', 'Nina', 'Omar', 'Pia', 'Quinn', 'Ravi', 'Sara', 'Tom', 'Uma', 'Vic', 'Will', 'Xin', 'Yara']
LAST = ['Lovelace', 'Ng', 'Park', 'Shah', 'Brown', 'Kelly', 'Hopper', 'Martin', 'Ross', 'Tran', 'Silva', 'Novak', 'Weber', 'Costa', 'Haddad', 'Berg', 'Moore', 'Iyer', 'Lund', 'Reid', 'Das', 'Quist', 'Evans', 'Li', 'Ali']
rows = [f'{f} {l},{f.lower()}.{l.lower()}@example.com,0491 570 {100 + i:03d}' for i, (f, l) in enumerate(zip(FIRST, LAST))]
open('qa-contacts-25.csv', 'w').write('name,email,phone\n' + '\n'.join(rows) + '\n')
# A malformed list: line 4 has two fields, line 6 an email without @ (lines counted from the header, line 1).
open('qa-contacts-bad.csv', 'w').write('name,email,phone\n' + '\n'.join([rows[0], rows[1], 'Chloe Park,0491 570 102', rows[3], 'Ella Brown,ella.brown.example.com,0491 570 104']) + '\n')
print('ok')
