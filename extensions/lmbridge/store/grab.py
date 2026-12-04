"""Capture the headed smoke harness's Xvfb display, including the action popup."""
import os
from pathlib import Path
import sys
from PIL import Image, ImageGrab

state, = sys.argv[1:]
assert state in ("granted", "paused")
screen = ImageGrab.grab(xdisplay=os.environ["DISPLAY"]).convert("RGB")
assert screen.size == (1280, 900)
image = screen.crop((0, 0, 1280, 800))
assets = Path(__file__).resolve().parent / "assets"
image.save(assets / f"{state}-1280x800.png")
image.resize((640, 400), Image.Resampling.LANCZOS).save(assets / f"{state}-640x400.png")
