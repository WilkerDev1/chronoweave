#!/usr/bin/env bash
# Regenerate the ChronoWeave emblem SVG and its hicolor PNG renditions.
#
#   packaging/scripts/generate-icons.sh            # SVG + PNGs
#   SKIP_SVG=1 packaging/scripts/generate-icons.sh # PNGs only (keep edited SVG)
#
# Output: packaging/assets/dev.chronoweave.Tracker.svg
#         packaging/assets/icons/<N>x<N>/dev.chronoweave.Tracker.png
# Rasteriser preference: rsvg-convert > inkscape > magick. Output is
# deterministic for a given rasteriser version (metadata is stripped).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ASSETS="$(cd -- "${SCRIPT_DIR}/../assets" && pwd)"
APP_ID="dev.chronoweave.Tracker"
SVG="${ASSETS}/${APP_ID}.svg"
SIZES=(32 48 64 128 256 512)

if [[ "${SKIP_SVG:-0}" != "1" ]]; then
  python3 "${SCRIPT_DIR}/make-emblem-svg.py" "${SVG}" >/dev/null
fi

render() {
  local size="$1" out="$2"
  if command -v rsvg-convert >/dev/null 2>&1; then
    rsvg-convert --width "${size}" --height "${size}" --keep-aspect-ratio \
      --format png --output "${out}" "${SVG}"
  elif command -v inkscape >/dev/null 2>&1; then
    inkscape "${SVG}" --export-type=png --export-filename="${out}" \
      --export-width="${size}" --export-height="${size}" >/dev/null 2>&1
  elif command -v magick >/dev/null 2>&1; then
    magick -background none -density 384 "${SVG}" -resize "${size}x${size}" \
      -strip "PNG32:${out}"
  else
    echo "error: need rsvg-convert, inkscape or magick to rasterise icons" >&2
    exit 1
  fi
}

for size in "${SIZES[@]}"; do
  dir="${ASSETS}/icons/${size}x${size}"
  mkdir -p "${dir}"
  render "${size}" "${dir}/${APP_ID}.png"
  printf 'icon %4sx%-4s %s\n' "${size}" "${size}" "${dir}/${APP_ID}.png"
done
