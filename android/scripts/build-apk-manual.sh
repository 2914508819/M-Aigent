#!/usr/bin/env bash
# Manual APK pipeline (aapt2 + kotlinc + d8 + apksigner) for environments
# where the Gradle daemon cannot run. Paths default to this workspace's
# tool layout; override via ANDROID_TOOLS / PROJ / APK_OUT.
# Small APK: runtime components are downloaded in-app, not bundled.
set -e
TOOLS=${ANDROID_TOOLS:-$HOME/workspace/tools/android}
export JAVA_HOME=$TOOLS/jdk17
export PATH=$JAVA_HOME/bin:$PATH
BT=$TOOLS/sdk/build-tools/34.0.0
AJAR=$TOOLS/sdk/platforms/android-34/android.jar
PROJ=${PROJ:-$HOME/workspace/projects/M-Aigent}
SRC=$PROJ/android/app/src/main
WORK=$TOOLS/manual-build-325
rm -rf $WORK; mkdir -p $WORK/gen $WORK/classes $WORK/dex
$BT/aapt2 compile --dir $SRC/res -o $WORK/res.zip
$BT/aapt2 link -o $WORK/base.apk -I $AJAR --manifest $SRC/AndroidManifest.xml --java $WORK/gen $WORK/res.zip
$TOOLS/kotlinc/bin/kotlinc -include-runtime -classpath $AJAR -d $WORK/classes $SRC/java/com/maigent/host/*.kt $(find $WORK/gen -name "*.java")
cd $WORK/classes && jar cf $WORK/classes.jar . && cd $WORK
$BT/d8 --lib $AJAR --min-api 26 --output $WORK/dex $WORK/classes.jar $TOOLS/kotlinc/lib/kotlin-stdlib.jar
cp $WORK/base.apk $WORK/unsigned.apk
cd $WORK/dex && zip -q $WORK/unsigned.apk classes.dex
# libbunwrap.so: tiny PIE executable for Magpie plugin Bun (W^X
# wrapper, 3.3.4). Stored uncompressed so zipalign -p page-aligns
# it; extractNativeLibs=true lands it in nativeLibraryDir.
if [ -f $SRC/jniLibs/arm64-v8a/libbunwrap.so ]; then
  mkdir -p $WORK/lib/arm64-v8a
  cp $SRC/jniLibs/arm64-v8a/libbunwrap.so $WORK/lib/arm64-v8a/
  cd $WORK && zip -q -0 $WORK/unsigned.apk lib/arm64-v8a/libbunwrap.so
else
  echo "warn: libbunwrap.so missing; Magpie plugin Bun stays broken" >&2
fi
$BT/zipalign -f -p 4 $WORK/unsigned.apk $WORK/aligned.apk
$BT/apksigner sign --ks $TOOLS/debug.keystore --ks-pass pass:android --key-pass pass:android --out ${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.2.5-debug.apk} $WORK/aligned.apk
$BT/apksigner verify --verbose ${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.2.5-debug.apk} | head -5
$BT/aapt2 dump badging ${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.2.5-debug.apk} | head -5
ls -lh ${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.2.5-debug.apk}
unzip -l ${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.2.5-debug.apk} 
