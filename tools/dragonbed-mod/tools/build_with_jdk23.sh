#!/bin/bash
# PC で dragonbed をビルドする（BotBoatNavigatorMod/tools/build_with_jdk23.sh と同じ手順。JDK 23 で Java 21 向け、gradle は --offline）
# 使い方: bash tools/build_with_jdk23.sh [genSources]   → build/libs/dragonbed-*.jar
set -e
HERE="$(cd "$(dirname "$0")/.." && pwd)"
JDK="${JDK23:-C:/Users/aryo0/.jdks/openjdk-23.0.2}"
WORK="${TMPDIR:-/tmp}/dragonbed-build"
mkdir -p "$WORK"
rm -rf "$WORK/src"
cp -r "$HERE/gradle" "$HERE/gradlew" "$HERE/gradlew.bat" "$HERE/build.gradle" "$HERE/gradle.properties" "$HERE/settings.gradle" "$HERE/src" "$WORK/"
sed -i "/^plugins {/,/^}/d" "$WORK/settings.gradle"
cat > "$WORK/jdk23.init.gradle" <<'EOG'
allprojects {
    afterEvaluate { p ->
        p.java.toolchain.languageVersion = JavaLanguageVersion.of(23)
        p.tasks.withType(JavaCompile).configureEach { options.release = 21 }
    }
}
EOG
cd "$WORK"
JAVA_HOME="$JDK" ./gradlew.bat --offline -I "jdk23.init.gradle" ${1:-build}
if [ -z "$1" ]; then mkdir -p "$HERE/build/libs"; cp "$WORK"/build/libs/dragonbed-*[0-9].jar "$HERE/build/libs/"; echo "jar: $HERE/build/libs"; fi
