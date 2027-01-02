#!/usr/bin/env bash
set -euo pipefail
version=15-robolectric-14663667-2-i7
jar="android-all-instrumented-$version.jar"
path="org/robolectric/android-all-instrumented/$version/$jar"
mkdir "$RUNNER_TEMP/robolectric"
cd "$RUNNER_TEMP/robolectric"
# A Retry-After response from Central can exceed the remaining job time.
curl -fsSL --connect-timeout 15 --max-time 180 "https://repo.maven.apache.org/maven2/$path" -o "$jar" ||
  curl -fsSL --connect-timeout 15 --max-time 180 "https://maven-central.storage-download.googleapis.com/maven2/$path" -o "$jar"
echo "e2eaa7eb7ddc939e24b3d34205cb727469e979d4228a2b16a28436f8f62605a15991b701b202e5b3dfc36a6a9b4d19538d4f37a0b92275d9eccf380561df8145  $jar" | sha512sum -c -
