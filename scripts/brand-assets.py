#!/usr/bin/env python3
"""Generate the dashboard's raster brand assets from committed sources.

Outputs (into src/web/assets/):
  apple-touch-icon.png  180x180 home-screen icon — drawn from the same
                        geometry and palette as favicon.svg.
  og.png                1200x630 link-unfurl card — the committed artwork in
                        scripts/brand/og-bg.png (AI-generated, regenerate with
                        an image model if you want different art) plus the
                        logo mark and exact brand text composited on top.

    python3 scripts/brand-assets.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "src" / "web" / "assets"
ART = REPO / "scripts" / "brand" / "og-bg.png"
DEJAVU = "/usr/share/fonts/truetype/dejavu/"

BG = "#0e0e10"
CARD = "#1a1a1f"
BORDER = "#2e2e36"
TEXT = "#f2f2f3"
SUBTITLE = "#a9a9b0"
MUTED = "#8a8a92"
GREEN = "#3ecf8e"
BLUE = "#7aa2f7"
BAR_MUTED = "#52525b"

TITLE = "LiteLLM Dash"
SUBTITLE_LINES = ["Tokens, latency and provider routing", "through your LiteLLM proxy."]
FOOTER = "self-hosted · live gateway stats"


def rounded(draw: ImageDraw.ImageDraw, box, radius, **kw) -> None:
    draw.rounded_rectangle(box, radius=radius, **kw)


def bars_in_tile(draw: ImageDraw.ImageDraw, x: float, y: float, size: float) -> None:
    """The three ascending usage bars from favicon.svg (viewBox 0 0 64 64),
    scaled to sit inside a tile of `size` at (x, y)."""
    s = size / 64.0
    ox, oy = x, y
    for i, (bx, by, bh, color) in enumerate(
        [
            (10, 36, 14, BAR_MUTED),
            (26, 26, 24, BLUE),
            (42, 16, 34, GREEN),
        ]
    ):
        rounded(
            draw,
            (ox + bx * s, oy + by * s, ox + (bx + 12) * s, oy + (by + bh) * s),
            radius=3 * s,
            fill=color,
        )


def make_touch_icon() -> None:
    """180x180 iOS home-screen icon, drawn at 4x and downsampled. iOS masks
    its own corners, so this is full-bleed dark with a centered glyph."""
    scale = 4
    size = 180 * scale  # 720
    im = Image.new("RGB", (size, size), BG)
    draw = ImageDraw.Draw(im)
    bw, gap = 68, 22
    x0 = (size - (3 * bw + 2 * gap)) / 2
    baseline = 536  # block vertical center (536-175) lands on 361 ~ canvas center
    for i, (bh, color) in enumerate([(150, BAR_MUTED), (250, BLUE), (350, GREEN)]):
        bx = x0 + i * (bw + gap)
        rounded(draw, (bx, baseline - bh, bx + bw, baseline), radius=bw // 4, fill=color)
    im = im.resize((180, 180), Image.LANCZOS)
    im.save(OUT / "apple-touch-icon.png", optimize=True)


def make_og_card() -> None:
    """1200x630 unfurl card: committed art + scrim + crisp 2x text overlay."""
    width, height = 1200, 630
    art = Image.open(ART).convert("RGB")
    # cover-fit the 16:9 art into 1200x630, cropping the surplus height
    scaled = art.resize((width, round(art.height * width / art.width)), Image.LANCZOS)
    top = (scaled.height - height) // 2
    card = scaled.crop((0, top, width, top + height)).convert("RGBA")

    # horizontal scrim so the left-side text keeps contrast over the art
    scrim = Image.new("L", (width, 1), 0)
    for x in range(width):
        # 150 alpha at the left edge fading out by 62% width
        scrim.putpixel((x, 0), max(0, round(150 * (1 - x / (width * 0.62)))))
    scrim = scrim.resize((width, height))
    card.paste(Image.new("RGBA", (width, height), (8, 8, 10, 255)), (0, 0), scrim)

    # overlay at 2x, then downsample — keeps type and rounded rects crisp
    scale = 2
    ov = Image.new("RGBA", (width * scale, height * scale), (0, 0, 0, 0))
    draw = ImageDraw.Draw(ov)

    # logo tile above the title
    tile_x, tile_y, tile = 200, 250, 240
    rounded(
        draw,
        (tile_x, tile_y, tile_x + tile, tile_y + tile),
        radius=round(tile * 0.22),
        fill=CARD,
        outline=BORDER,
        width=5,
    )
    bars_in_tile(draw, tile_x, tile_y, tile)

    bold = ImageFont.truetype(DEJAVU + "DejaVuSans-Bold.ttf", 144)
    reg = ImageFont.truetype(DEJAVU + "DejaVuSans.ttf", 58)
    small = ImageFont.truetype(DEJAVU + "DejaVuSans.ttf", 42)

    def fit(font_path: str, start: int, text: str, max_w: int) -> ImageFont.FreeTypeFont:
        size_px = start
        while size_px > 10:
            f = ImageFont.truetype(font_path, size_px)
            if draw.textlength(text, font=f) <= max_w:
                return f
            size_px -= 4
        return ImageFont.truetype(font_path, 10)

    max_text_w = 1250  # overlay is 2x; the chart art starts around x=630 (1x)
    title_font = fit(DEJAVU + "DejaVuSans-Bold.ttf", 144, TITLE, max_text_w)
    sub_font = fit(DEJAVU + "DejaVuSans.ttf", 58, SUBTITLE_LINES[0], max_text_w)

    tx = 200
    ty = tile_y + tile + 66
    draw.text((tx, ty), TITLE, font=title_font, fill=TEXT)
    ty += title_font.size + 34
    for line in SUBTITLE_LINES:
        draw.text((tx, ty), line, font=sub_font, fill=SUBTITLE)
        ty += sub_font.size + 18

    # footer: green live dot + caption
    fy = height * scale - 130
    draw.ellipse((tx, fy, tx + 26, fy + 26), fill=GREEN)
    draw.text((tx + 48, fy - 6), FOOTER, font=small, fill=MUTED)

    card.alpha_composite(ov.resize((width, height), Image.LANCZOS))
    card.convert("RGB").save(OUT / "og.png", optimize=True)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    make_touch_icon()
    make_og_card()
    for name in ("apple-touch-icon.png", "og.png"):
        p = OUT / name
        print(f"{p.relative_to(REPO)}: {Image.open(p).size}, {p.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
