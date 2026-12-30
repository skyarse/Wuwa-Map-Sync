#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PYTHONDONTWRITEBYTECODE=1

# actionlint 1.7.12 predates the ubuntu-26.04 runner.
SHELLCHECK_OPTS='--severity=warning' actionlint -ignore '^label "ubuntu-26\.04" is unknown\.'

node --test tests/*.test.cjs
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
node scripts/package.mjs --stage-only --stage-dir "$stage"
npx --yes web-ext@10.10.0 lint --self-hosted --source-dir "$stage"

python3 - <<'PY'
from pathlib import Path
import xml.etree.ElementTree as ET

def keys(folder):
    root = ET.parse(Path("android/app/src/main/res") / folder / "strings.xml")
    return {(element.tag, element.attrib["name"]) for element in root.getroot()
            if element.get("translatable") != "false"}

different = keys("values") ^ keys("values-ru")
if different:
    raise SystemExit(f"Android translation mismatch: {sorted(different)}")
PY

MAP_VERSION=$(node -p "require('./manifest.json').version")
[[ "$MAP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid manifest version" >&2; exit 1; }
export MAP_VERSION
cd android
gradle_cmd=(gradle)
if [[ -x ./gradlew ]] && ! command -v utaru-dev >/dev/null; then
    gradle_cmd=(./gradlew)
fi
"${gradle_cmd[@]}" --no-daemon --max-workers=1 \
    -Dorg.gradle.jvmargs="-Xmx1350m -XX:ActiveProcessorCount=2 -Dfile.encoding=UTF-8" \
    -Pkotlin.compiler.execution.strategy=in-process testDebugUnitTest lintDebug assembleDebug
