"""Rebuild the tiny synthetic fixtures locally (Pillow, pillow-heif and ffmpeg; not needed by CI)."""
from pathlib import Path
import subprocess
from PIL import Image, ImageDraw
import pillow_heif

root = Path(__file__).parent
size = (48, 32)
red, green, blue = (210, 26, 34), (34, 196, 60), (25, 45, 217)
cover = Image.new("RGB", size, red)
ImageDraw.Draw(cover).rectangle((24, 0, 47, 31), fill=blue)
exif = Image.Exif()
exif[274], exif[270] = 6, "synthetic-only-exif"
cover.save(root / "cover.jpg", quality=96, exif=exif)
subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                "color=c=green:s=48x32:r=2", "-t", "1", "-c:v", "libx264",
                "-pix_fmt", "yuv420p", "-map_metadata", "-1", str(root / "green.mp4")], check=True)

first = Image.new("RGBA", size)
ImageDraw.Draw(first).rectangle((4, 4, 43, 27), fill=red + (255,))
ImageDraw.Draw(first).rectangle((7, 5, 9, 7), fill=(0, 0, 0, 0))
middle = first.copy()
ImageDraw.Draw(middle).rectangle((24, 8, 39, 23), fill=green + (255,))
last = middle.copy()
ImageDraw.Draw(last).rectangle((6, 8, 19, 23), fill=blue + (255,))
frames = dict(save_all=True, append_images=[middle, last], loop=0, duration=100)
first.save(root / "delta.webp", lossless=True, background=(0, 0, 0, 0), **frames)
Image.new("RGB", size, "white").save(root / "blank-middle.webp", lossless=True, save_all=True,
    append_images=[Image.new("RGB", size, "black"), Image.new("RGB", size, green)], duration=100)
first.save(root / "delta.gif", disposal=1, **frames)
# A four-frame GIF: frame 1 restores the previous red canvas before frame 2's blue delta.
gif = bytearray((root / "delta.gif").read_bytes())
controls = [p for p in range(len(gif) - 2) if gif[p:p+3] == b"\x21\xf9\x04"]
assert len(controls) == 3 and gif[-1] == 0x3b
gif[controls[1] + 3] = 3 << 2 | (gif[controls[1] + 3] & 1)
(root / "restore.gif").write_bytes(gif[:-1] + gif[controls[2]:])
poster = Image.new("RGBA", size)
ImageDraw.Draw(poster).rectangle((4, 4, 43, 27), fill=(242, 206, 16, 255))
poster.save(root / "poster.png", default_image=True, save_all=True, append_images=[first, middle, last], duration=100)

clean = Image.new("RGB", size)
clean.paste(cover)
pillow_heif.from_pillow(clean).save(root / "primary.heic", quality=90)
