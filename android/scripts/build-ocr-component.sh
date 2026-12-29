#!/usr/bin/env bash
# Builds the downloadable ML Kit 中文 OCR component (3.5.6):
#   android/dist-components/mlkit-ocr-arm64.zip
#     payload.zip                  (classes.dex + ML Kit model assets)
#     lib/arm64-v8a/libmlkit_google_ocr_pipeline.so
# Same channel as Node/Magpie: upload next to components.json on the
# release (or the user's own download base URL); the APK downloads it
# via Components spec "ocr" and OcrEngine loads it with
# DexClassLoader + reflection. The APK itself carries no ML Kit.
# Inputs: ML Kit AARs/jars in $TOOLS/mlkit-deps (Google Maven;
# text-recognition-chinese 16.0.1 + transitive, arm64 only).
set -e
TOOLS=${ANDROID_TOOLS:-$HOME/workspace/tools/android}
export JAVA_HOME=$TOOLS/jdk17
export PATH=$JAVA_HOME/bin:$PATH
BT=$TOOLS/sdk/build-tools/34.0.0
AJAR=$TOOLS/sdk/platforms/android-34/android.jar
PROJ=${PROJ:-$HOME/workspace/projects/M-Aigent}
DEPS=${MLKIT_DEPS:-$TOOLS/mlkit-deps}
OUT=${OUT_DIR:-$PROJ/android/dist-components}
WORK=$TOOLS/ocr-component-build
rm -rf $WORK; mkdir -p $WORK/deps $WORK/dex $WORK/payload $WORK/pkg/lib/arm64-v8a $OUT
JARS=""
for aar in $DEPS/*.aar; do
  name=$(basename $aar .aar)
  mkdir -p $WORK/deps/$name
  (cd $WORK/deps/$name && unzip -q -o $aar)
  [ -f $WORK/deps/$name/classes.jar ] && JARS="$JARS $WORK/deps/$name/classes.jar"
  # Model assets only; library res/ is not needed by the OCR pipeline
  # (no UI), and manifest entries are handled explicitly in OcrEngine.
  if [ -d $WORK/deps/$name/assets ]; then
    cp -r $WORK/deps/$name/assets $WORK/payload/
  fi
  if [ -d $WORK/deps/$name/jni/arm64-v8a ]; then
    cp $WORK/deps/$name/jni/arm64-v8a/*.so $WORK/pkg/lib/arm64-v8a/
  fi
done
for jar in $DEPS/*.jar; do JARS="$JARS $jar"; done
$BT/d8 --lib $AJAR --min-api 26 --output $WORK/dex $JARS
cp $WORK/dex/classes*.dex $WORK/payload/
(cd $WORK/payload && zip -q -r -9 $WORK/pkg/payload.zip .)
rm -f $OUT/mlkit-ocr-arm64.zip
(cd $WORK/pkg && zip -q -r -9 $OUT/mlkit-ocr-arm64.zip payload.zip lib)
ls -lh $OUT/mlkit-ocr-arm64.zip
unzip -l $OUT/mlkit-ocr-arm64.zip
sha256sum $OUT/mlkit-ocr-arm64.zip
