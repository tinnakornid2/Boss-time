#!/usr/bin/env bash
# Builds the app without Gradle. Usage: build.sh [test]
#   (none) -> the real app, signed with the owner's key outside the repository
#   test   -> a separate app (.test) that listens to the shell's notifications and calls a site on this PC
set -euo pipefail
cd "$(dirname "$0")"
T=${ANDROID_TOOLS:-D:/android-build-tools}
OUT=${OUT:-D:/BossTracker-Rift-App}
export JAVA_HOME=$(ls -d "$T"/jdk/*/ | head -1)
JDK="${JAVA_HOME}bin"; BT=$(ls -d "$T"/build-tools/*/ | head -1); JAR=$(ls "$T"/platform/*/android.jar | head -1)
VERSION=4
W=$(mktemp -d); W=$(cygpath -m "$W"); trap 'rm -rf "$W"' EXIT
mkdir -p "$W/src" "$W/classes" "$W/gen" "$OUT"
cp -r src/* "$W/src/"; cp AndroidManifest.xml "$W/"
NAME=MalukSignal; EXTRA=()
if [ "${1:-}" = test ]; then
    NAME=MalukSignal-test; EXTRA=(--rename-manifest-package app.bosstracker.rift.test)
    sed -i 's#https://boss-time-eloni.vercel.app#http://127.0.0.1:4611#; s#com.ncsoft.community#com.android.shell#' "$W/src/app/bosstracker/rift/Config.java"
    sed -i 's/usesCleartextTraffic="false"/usesCleartextTraffic="true"/' "$W/AndroidManifest.xml"
fi
"$JDK/javac" -encoding UTF-8 -d "$W/unit" src/app/bosstracker/rift/{Logic,Config}.java test/LogicTest.java
"$JDK/java" -cp "$W/unit" app.bosstracker.rift.LogicTest
"$BT/aapt2" compile --dir res -o "$W/res.zip"
"$BT/aapt2" link -o "$W/app.apk" -I "$JAR" --manifest "$W/AndroidManifest.xml" --min-sdk-version 26 --target-sdk-version 34 \
    --version-code $VERSION --version-name 1.$VERSION ${EXTRA[@]+"${EXTRA[@]}"} "$W/res.zip"
"$JDK/javac" -encoding UTF-8 -source 11 -target 11 -Xlint:-options -classpath "$JAR" -d "$W/classes" "$W"/src/app/bosstracker/rift/*.java
"$JDK/java" -cp "$BT/lib/d8.jar" com.android.tools.r8.D8 --min-api 26 --lib "$JAR" --output "$W" $(find "$W/classes" -name '*.class')
(cd "$W" && "$JDK/jar" uf app.apk classes.dex)
"$BT/zipalign" -f 4 "$W/app.apk" "$W/aligned.apk"
# The key must stay the same or Android refuses updates. It never goes into the repository.
K="$OUT/signing"; mkdir -p "$K"
if [ ! -f "$K/key.p12" ]; then
    "$JDK/java" -version 2>/dev/null; head -c 24 /dev/urandom | base64 | tr -d '/+=\n' > "$K/password.txt"
    "$JDK/keytool" -genkeypair -keystore "$K/key.p12" -storetype PKCS12 -alias app -keyalg RSA -keysize 3072 -validity 10950 \
        -dname "CN=Maluk Signal" -storepass:file "$K/password.txt"
fi
"$JDK/java" -jar "$BT/lib/apksigner.jar" sign --ks "$K/key.p12" --ks-pass "file:$K/password.txt" --out "$OUT/$NAME.apk" "$W/aligned.apk"
rm -f "$OUT/$NAME.apk.idsig"
"$JDK/java" -jar "$BT/lib/apksigner.jar" verify "$OUT/$NAME.apk" && echo "built $OUT/$NAME.apk"
