#!/bin/bash
# Build the NanoClaw agent container image

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

IMAGE_NAME="nanoclaw-agent"
TAG="${1:-latest}"
CONTAINER_RUNTIME="${CONTAINER_RUNTIME:-docker}"

# Stage the calendar MCP tool from the sibling tools/ dir into the build
# context so the Dockerfile can COPY it without widening the context to the
# parent directory (which would include node_modules, data/, .git, etc).
TOOLS_SRC="$SCRIPT_DIR/../../tools"
TOOLS_DST="$SCRIPT_DIR/tools-staged"
rm -rf "$TOOLS_DST"
trap 'rm -rf "$TOOLS_DST"' EXIT
if [ -d "$TOOLS_SRC" ]; then
  cp -a "$TOOLS_SRC" "$TOOLS_DST"
  # Don't ship the host-side credentials into the image — they're bind-mounted
  # at runtime from the host. The Python venv reads CAL_CREDENTIALS_FILE.
  find "$TOOLS_DST" -name ".env" -type f -delete
  find "$TOOLS_DST" -name "__pycache__" -type d -prune -exec rm -rf {} +
else
  echo "WARNING: $TOOLS_SRC not found; calendar MCP will be absent from the image." >&2
  mkdir -p "$TOOLS_DST"
  # Provide a stub requirements.txt so the venv install step doesn't fail.
  : > "$TOOLS_DST/requirements.txt"
fi

echo "Building NanoClaw agent container image..."
echo "Image: ${IMAGE_NAME}:${TAG}"

${CONTAINER_RUNTIME} build -t "${IMAGE_NAME}:${TAG}" .

echo ""
echo "Build complete!"
echo "Image: ${IMAGE_NAME}:${TAG}"
echo ""
echo "Test with:"
echo "  echo '{\"prompt\":\"What is 2+2?\",\"groupFolder\":\"test\",\"chatJid\":\"test@g.us\",\"isMain\":false}' | ${CONTAINER_RUNTIME} run -i ${IMAGE_NAME}:${TAG}"
