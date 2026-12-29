package com.maigent.host

import android.content.Context
import android.content.ContextWrapper
import android.content.res.AssetManager
import android.graphics.Bitmap
import android.graphics.Rect
import dalvik.system.DexClassLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.lang.reflect.InvocationTargetException

/**
 * ML Kit Text Recognition (Chinese), as a downloadable component
 * (3.5.6 — user direction: same 安装后下载组件 channel as Node/
 * Magpie, APK stays small). The APK contains only this loader;
 * the ML Kit dex + model assets (payload.zip) and the native OCR
 * pipeline .so arrive via Components spec "ocr"
 * (mlkit-ocr-arm64.zip) and are loaded with DexClassLoader +
 * reflection, so no com.google.mlkit class is linked at build time.
 *
 * Component missing => honest OCR_COMPONENT_MISSING error telling
 * the user to download it （设置/首页「拉取组件」); never fake OCR.
 *
 * Coordinates are screenshot pixels; the screenshot fed here is
 * full-resolution, so boxes map 1:1 onto screen coordinates.
 */
object OcrEngine {

    data class Box(val text: String, val bounds: Rect) {
        val centerX: Float get() = bounds.exactCenterX()
        val centerY: Float get() = bounds.exactCenterY()
        fun toJson(): JSONObject = JSONObject()
            .put("text", text)
            .put(
                "bounds",
                JSONArray(listOf(bounds.left, bounds.top, bounds.right, bounds.bottom)),
            )
            .put("center", JSONArray(listOf(centerX.toInt(), centerY.toInt())))
    }

    sealed class Result {
        data class Ok(val boxes: List<Box>, val width: Int, val height: Int) : Result()
        data class Err(val code: String, val message: String) : Result()
    }

    fun componentReady(context: Context): Boolean =
        Components.ocrPayload(context).isFile && Components.ocrNativeLib(context).isFile

    private fun missing(): Result.Err = Result.Err(
        "OCR_COMPONENT_MISSING",
        "ML Kit OCR 组件未下载，无法识别。OCR 不在 APK 内（走下载组件通道）；" +
            "请用户在宿主首页/设置点「拉取组件」下载「ML Kit 中文 OCR」后重试。" +
            "不要猜坐标；控件树档定位不受影响。",
    )

    // Loaded once per process; the recognizer holds the model.
    @Volatile private var recognizer: Any? = null
    @Volatile private var loader: ClassLoader? = null

    @Synchronized
    private fun ensureLoaded(context: Context): Any {
        recognizer?.let { return it }
        val payload = Components.ocrPayload(context)
        val nativeDir = Components.ocrNativeLibDir(context)
        // Android 14+ refuses writable dex files (W^X).
        if (payload.canWrite()) payload.setReadOnly()
        val optimized = File(context.codeCacheDir, "ocr-dex").apply { mkdirs() }
        val dex = DexClassLoader(
            payload.absolutePath,
            optimized.absolutePath,
            nativeDir.absolutePath,
            context.classLoader,
        )
        loader = dex

        // ML Kit reads its bundled model from assets; point a wrapper
        // context's AssetManager at the component payload zip.
        val assets = AssetManager::class.java.newInstance()
        AssetManager::class.java
            .getMethod("addAssetPath", String::class.java)
            .invoke(assets, payload.absolutePath)
        val app = context.applicationContext
        val wrapped = object : ContextWrapper(app) {
            override fun getAssets(): AssetManager = assets
            override fun getApplicationContext(): Context = this
        }

        // No MlKitInitProvider/discovery service in the manifest (their
        // classes live in the component), so initialize explicitly with
        // the three registrars the discovery service would have found.
        val registrars = listOf(
            "com.google.mlkit.common.internal.CommonComponentRegistrar",
            "com.google.mlkit.vision.common.internal.VisionCommonRegistrar",
            "com.google.mlkit.vision.text.internal.TextRegistrar",
        ).map { dex.loadClass(it).getDeclaredConstructor().newInstance() }
        val mlKitContext = dex.loadClass("com.google.mlkit.common.sdkinternal.MlKitContext")
        mlKitContext
            .getMethod("initializeIfNeeded", Context::class.java, List::class.java)
            .invoke(null, wrapped, registrars)

        val optionsClass =
            dex.loadClass("com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions")
        val builder = optionsClass.getDeclaredClasses()
            .first { it.simpleName == "Builder" }
            .getDeclaredConstructor().newInstance()
        val options = builder.javaClass.getMethod("build").invoke(builder)
        val textRecognition = dex.loadClass("com.google.mlkit.vision.text.TextRecognition")
        val client = textRecognition.methods
            .first { it.name == "getClient" && it.parameterCount == 1 }
            .invoke(null, options)
        recognizer = client
        return client
    }

    /** Blocking OCR over a full-resolution screenshot bitmap. */
    fun recognize(context: Context, bitmap: Bitmap): Result {
        if (!componentReady(context)) return missing()
        return try {
            val client = ensureLoaded(context)
            val dex = loader!!
            val inputImage = dex.loadClass("com.google.mlkit.vision.common.InputImage")
            val image = inputImage
                .getMethod("fromBitmap", Bitmap::class.java, Int::class.javaPrimitiveType)
                .invoke(null, bitmap, 0)
            val task = client.javaClass.methods
                .first { it.name == "process" && it.parameterCount == 1 }
                .invoke(client, image)
            val tasks = dex.loadClass("com.google.android.gms.tasks.Tasks")
            val text = tasks.methods
                .first { it.name == "await" && it.parameterCount == 3 }
                .invoke(
                    null, task, 30L,
                    java.util.concurrent.TimeUnit.SECONDS,
                )
            val boxes = mutableListOf<Box>()
            val blocks = text.javaClass.getMethod("getTextBlocks").invoke(text) as List<*>
            for (block in blocks) {
                val lines = block!!.javaClass.getMethod("getLines").invoke(block) as List<*>
                for (line in lines) {
                    val bounds = line!!.javaClass.getMethod("getBoundingBox")
                        .invoke(line) as? Rect ?: continue
                    val value = (line.javaClass.getMethod("getText").invoke(line) as String).trim()
                    if (value.isEmpty() || bounds.isEmpty) continue
                    boxes += Box(value, Rect(bounds))
                }
            }
            Result.Ok(boxes, bitmap.width, bitmap.height)
        } catch (e: InvocationTargetException) {
            Result.Err("OCR_FAILED", "ML Kit OCR 失败：${e.targetException?.message ?: e.message}")
        } catch (e: Exception) {
            Result.Err("OCR_FAILED", "ML Kit OCR 失败：${e.message}")
        }
    }

    /**
     * Best box for [target]: exact text first, then contains,
     * then contained-by; ties break to the smallest box (the
     * tightest label, not a whole paragraph). Null = honestly
     * not found; never invent coordinates.
     */
    fun match(boxes: List<Box>, target: String): Box? {
        val needle = target.trim()
        if (needle.isEmpty()) return null
        fun rank(box: Box): Int = when {
            box.text == needle -> 0
            box.text.contains(needle) -> 1
            needle.contains(box.text) && box.text.length >= 2 -> 2
            else -> 3
        }
        return boxes
            .map { rank(it) to it }
            .filter { it.first < 3 }
            .sortedWith(
                compareBy<Pair<Int, Box>> { it.first }
                    .thenBy { it.second.bounds.width() * it.second.bounds.height() },
            )
            .firstOrNull()?.second
    }
}
