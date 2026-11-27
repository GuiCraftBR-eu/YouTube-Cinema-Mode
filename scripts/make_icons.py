"""Draw the extension's small player icon with antialiased edges."""

from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "extension" / "icons"
SCALE = 4


def icon(size):
    factor = size * SCALE / 96
    image = Image.new("RGBA", (size * SCALE, size * SCALE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    def box(values):
        return tuple(round(value * factor) for value in values)

    def polygon(points):
        return [(round(x * factor), round(y * factor)) for x, y in points]

    draw.rounded_rectangle(box((2, 2, 94, 94)), radius=round(24 * factor), fill="#171923")
    draw.rounded_rectangle(box((12, 19, 84, 77)), radius=round(12 * factor), fill="#ef344a")
    draw.polygon(polygon(((41, 33), (41, 63), (64, 48))), fill="#ffffff")
    return image.resize((size, size), Image.Resampling.LANCZOS)


def main():
    DESTINATION.mkdir(parents=True, exist_ok=True)
    for size in (48, 96):
        icon(size).save(DESTINATION / f"icon-{size}.png", optimize=True)


if __name__ == "__main__":
    main()
