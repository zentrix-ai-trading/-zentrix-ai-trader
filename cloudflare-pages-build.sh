#!/usr/bin/env bash
set -euo pipefail

# Build a safe static-site artifact for Cloudflare Pages.
# Only root-level browser assets are copied; backend source, tests,
# GitHub workflows, and repository metadata are deliberately excluded.

rm -rf dist
mkdir -p dist

test -f index.html || { echo "index.html is missing" >&2; exit 1; }
cp index.html dist/

find . -maxdepth 1 -type f \( -name '*.js' -o -name '*.css' -o -name '*.svg' -o -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' -o -name '*.webp' -o -name '*.ico' -o -name '*.woff' -o -name '*.woff2' -o -name '*.txt' -o -name '*.webmanifest' \) -exec cp {} dist/ \;

for dir in assets images fonts; do
  if [ -d "$dir" ]; then
    cp -R "$dir" "dist/$dir"
  fi
done

echo "Cloudflare Pages artifact prepared:"
find dist -maxdepth 2 -type f | sort
