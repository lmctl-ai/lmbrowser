"""Regenerate the LM Bridge icon and store tile with Pillow on Linux."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

store = Path(__file__).resolve().parent
icons = store.parent / "extension"
mark = Image.new("RGBA", (512, 512))
pen = ImageDraw.Draw(mark)
pen.rounded_rectangle((64, 64, 447, 447), radius=85, fill="#205741")
# Two bridge piers, a deck and a single arch.
pen.line([(133, 337), (133, 216), (378, 216), (378, 337)], fill="#faf6de", width=32)
pen.arc((133, 148, 378, 338), 0, 180, fill="#a8e9b9", width=28)
for size in (16, 32, 48, 128):
    mark.resize((size, size), Image.Resampling.LANCZOS).save(icons / f"icon-{size}.png")
tile = Image.new("RGB", (880, 560), "#133c31")
draw = ImageDraw.Draw(tile)
for x in range(48, 850, 36):
    for y in range(44, 530, 36):
        draw.ellipse((x, y, x+2, y+2), fill="#315a4d")
badge = mark.resize((148, 148), Image.Resampling.LANCZOS)
tile.paste(badge, (25, 10), badge)
fonts = "/usr/share/fonts/truetype/dejavu/"
draw.text((185, 32), "LM Bridge", font=ImageFont.truetype(fonts+"DejaVuSans-Bold.ttf", 75), fill="#fbf9e8")
draw.text((58, 157), "Share a tab with a local client", font=ImageFont.truetype(fonts+"DejaVuSans.ttf", 43), fill="#b6e6c7")
shot = Image.open(store / "assets/granted-1280x800.png")
# The Xvfb harness fixes window geometry; crop the real consent controls.
card = shot.crop((768, 86, 1146, 230)).resize((756, 288), Image.Resampling.LANCZOS)
tile.paste(card, (60, 234))
tile.resize((440, 280), Image.Resampling.LANCZOS).save(store / "assets/promo-440x280.png")
