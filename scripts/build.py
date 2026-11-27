"""Build the unsigned Firefox package from the extension source."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension"
VERSION = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8"))["version"]
OUTPUT = ROOT / "dist" / f"YouTube-Cinema-Mode-{VERSION}-UNSIGNED.xpi"


def main():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(OUTPUT, "w", compression=ZIP_DEFLATED) as archive:
        for path in sorted(SOURCE.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(SOURCE).as_posix())
    print(f"Built {OUTPUT}")


if __name__ == "__main__":
    main()
