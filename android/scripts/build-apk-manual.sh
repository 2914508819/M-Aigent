#!/usr/bin/env bash
# Manual APK pipeline (aapt2 + kotlinc + d8 + apksigner) for environments
# where the Gradle daemon cannot run. 3.5.8: connector framework +
# GitHub connector, locate-mode buttons; still no ML Kit in the APK —
# OCR is a downloadable component (scripts/build-ocr-component.sh),
# loaded dynamically by OcrEngine, like Node/Magpie. APK stays ~1.4M.
set -e
TOOLS=${ANDROID_TOOLS:-$HOME/workspace/tools/android}
export JAVA_HOME=$TOOLS/jdk17
export PATH=$JAVA_HOME/bin:$PATH
BT=$TOOLS/sdk/build-tools/34.0.0
AJAR=$TOOLS/sdk/platforms/android-34/android.jar
PROJ=${PROJ:-$HOME/workspace/projects/M-Aigent}
SRC=$PROJ/android/app/src/main
WORK=$TOOLS/manual-build-377
rm -rf $WORK; mkdir -p $WORK/gen $WORK/classes $WORK/dex
$BT/aapt2 compile --dir $SRC/res -o $WORK/res.zip
$BT/aapt2 link -o $WORK/base.apk -I $AJAR --manifest $SRC/AndroidManifest.xml \
  --java $WORK/gen \
  $WORK/res.zip
$TOOLS/kotlinc/bin/kotlinc -include-runtime -classpath $AJAR -d $WORK/classes \
  $SRC/java/com/maigent/host/*.kt $(find $WORK/gen -name "*.java")
cd $WORK/classes && jar cf $WORK/classes.jar . && cd $WORK
$BT/d8 --lib $AJAR --min-api 26 --output $WORK/dex $WORK/classes.jar $TOOLS/kotlinc/lib/kotlin-stdlib.jar
cp $WORK/base.apk $WORK/unsigned.apk
cd $WORK/dex && zip -q $WORK/unsigned.apk classes*.dex
# libbunwrap.so -> lib/arm64-v8a/libbunwrap.so, stored uncompressed so
# zipalign -p page-aligns it; extractNativeLibs=true extracts it.
mkdir -p $WORK/lib/arm64-v8a
for so in libbunwrap.so libnodeshim.so; do
  if [ -f $SRC/jniLibs/arm64-v8a/$so ]; then
    cp $SRC/jniLibs/arm64-v8a/$so $WORK/lib/arm64-v8a/
  else
    echo "warn: $so missing" >&2
  fi
done
(cd $WORK && zip -q -0 $WORK/unsigned.apk lib/arm64-v8a/*.so)
$BT/zipalign -f -p 4 $WORK/unsigned.apk $WORK/aligned.apk
OUT=${APK_OUT:-$HOME/workspace/your_files/M-Aigent-host-3.7.7-debug.apk}
$BT/apksigner sign --ks $TOOLS/debug.keystore --ks-pass pass:android --key-pass pass:android --out $OUT $WORK/aligned.apk
$BT/apksigner verify --verbose $OUT | head -5
$BT/aapt2 dump badging $OUT | head -5
ls -lh $OUT
unzip -l $OUT | tail -25
