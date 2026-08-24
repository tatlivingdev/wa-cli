#!/usr/bin/env bash
#
# wa-cli installer
# Usage: ./install.sh
#
# Installs dependencies and symlinks `wa` to your PATH.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "📦 Installing dependencies..."
cd "$SCRIPT_DIR"
npm install --production

echo ""
echo "🔗 Creating 'wa' command..."

# Find a writable bin directory in PATH
BIN_DIR=""
for dir in "$HOME/.local/bin" "$HOME/bin" "/usr/local/bin"; do
  if [[ -d "$dir" && -w "$dir" ]]; then
    BIN_DIR="$dir"
    break
  fi
done

if [[ -z "$BIN_DIR" ]]; then
  mkdir -p "$HOME/.local/bin"
  BIN_DIR="$HOME/.local/bin"
  echo "   Created $BIN_DIR"
  # Check if it's in PATH
  if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
    echo ""
    echo "⚠️  Add this to your shell profile (~/.bashrc or ~/.zshrc):"
    echo "   export PATH=\"$BIN_DIR:\$PATH\""
  fi
fi

chmod +x "$SCRIPT_DIR/wa"
ln -sf "$SCRIPT_DIR/wa" "$BIN_DIR/wa"

echo ""
echo "✅ Done! Run 'wa start' to begin."
echo ""
echo "First time? Run 'wa qr' to scan the WhatsApp QR code."
