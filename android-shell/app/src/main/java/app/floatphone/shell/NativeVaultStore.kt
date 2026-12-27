package app.floatphone.shell

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/**
 * 原生本地全量保险箱存储（完全独立于系统 WebView 的 app_webview/ 缓存目录）。
 *
 * 目录结构：filesDir/float_vault/
 *   - manifest.json      当前有效清单（原子重命名提交）
 *   - manifest.prev.json 上一份健康清单
 *   - sources/<key>.json.gz  单数据源 GZIP 压缩 JSON（按内容哈希去重跳过）
 *   - media/<sha256>.bin     内容寻址多媒体二进制（按 SHA-256 去重复用）
 *   - staging/               写入临时区（异常中断不影响既有好备份）
 */
object NativeVaultStore {

    private const val VAULT_DIR = "float_vault"
    private const val SOURCES_DIR = "sources"
    private const val MEDIA_DIR = "media"
    private const val STAGING_DIR = "staging"
    private const val MANIFEST_FILE = "manifest.json"
    private const val MANIFEST_PREV_FILE = "manifest.prev.json"

    private data class SourceWriter(
        val key: String,
        val tmpFile: File,
        val targetFile: File,
        val fos: FileOutputStream,
        val gzip: GZIPOutputStream,
        val writer: OutputStreamWriter,
    )

    private data class MediaWriter(
        val ref: String,
        val tmpFile: File,
        val targetFile: File,
        val fos: FileOutputStream,
        val bos: BufferedOutputStream,
    )

    private data class SourceReader(
        val gzip: GZIPInputStream,
        val reader: BufferedReader,
    )

    private data class MediaReader(
        val bis: BufferedInputStream,
    )

    private val sourceWriters = ConcurrentHashMap<String, SourceWriter>()
    private val mediaWriters = ConcurrentHashMap<String, MediaWriter>()
    private val sourceReaders = ConcurrentHashMap<String, SourceReader>()
    private val mediaReaders = ConcurrentHashMap<String, MediaReader>()

    private fun rootDir(ctx: Context): File = File(ctx.applicationContext.filesDir, VAULT_DIR).apply { mkdirs() }
    private fun sourcesDir(ctx: Context): File = File(rootDir(ctx), SOURCES_DIR).apply { mkdirs() }
    private fun mediaDir(ctx: Context): File = File(rootDir(ctx), MEDIA_DIR).apply { mkdirs() }
    private fun stagingDir(ctx: Context): File = File(rootDir(ctx), STAGING_DIR).apply { mkdirs() }

    private fun safeId(raw: String): String =
        raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(160)

    private fun sourceFile(ctx: Context, sourceKey: String): File =
        File(sourcesDir(ctx), "${safeId(sourceKey)}.json.gz")

    private fun mediaFile(ctx: Context, ref: String): File =
        File(mediaDir(ctx), "${safeId(ref)}.bin")

    @Synchronized
    fun beginWrite(ctx: Context): Boolean {
        // 清理上一次中途被杀残留的临时写入句柄与文件，绝不碰已提交的正式备份
        sourceWriters.values.forEach { w ->
            runCatching { w.writer.close() }
            runCatching { w.tmpFile.delete() }
        }
        sourceWriters.clear()
        mediaWriters.values.forEach { w ->
            runCatching { w.bos.close() }
            runCatching { w.tmpFile.delete() }
        }
        mediaWriters.clear()

        stagingDir(ctx).listFiles()?.forEach { f ->
            runCatching { f.deleteRecursively() }
        }
        return true
    }

    fun hasSource(ctx: Context, sourceKey: String): Boolean {
        val f = sourceFile(ctx, sourceKey)
        return f.exists() && f.isFile && f.length() > 0L
    }

    fun hasMedia(ctx: Context, ref: String): Boolean {
        val f = mediaFile(ctx, ref)
        return f.exists() && f.isFile && f.length() > 0L
    }

    fun beginSourceWrite(ctx: Context, sourceKey: String): String {
        val safe = safeId(sourceKey)
        val handle = UUID.randomUUID().toString()
        val tmp = File(stagingDir(ctx), "${handle}_$safe.json.gz.tmp")
        val target = sourceFile(ctx, sourceKey)
        val fos = FileOutputStream(tmp)
        val gzip = GZIPOutputStream(BufferedOutputStream(fos, 32 * 1024))
        val writer = OutputStreamWriter(gzip, StandardCharsets.UTF_8)
        sourceWriters[handle] = SourceWriter(safe, tmp, target, fos, gzip, writer)
        return handle
    }

    fun appendSourceChunk(handleId: String, chunk: String): Boolean {
        val w = sourceWriters[handleId] ?: return false
        return runCatching {
            w.writer.write(chunk)
            true
        }.getOrElse { false }
    }

    fun finishSourceWrite(handleId: String): Boolean {
        val w = sourceWriters.remove(handleId) ?: return false
        return runCatching {
            w.writer.flush()
            w.gzip.finish()
            w.gzip.flush()
            runCatching { w.fos.fd.sync() }
            w.writer.close()
            // POSIX rename() atomically replaces targetFile when on the same filesystem
            val moved = w.tmpFile.renameTo(w.targetFile)
            if (!moved) {
                w.tmpFile.copyTo(w.targetFile, overwrite = true)
                w.tmpFile.delete()
            }
            true
        }.getOrElse {
            runCatching { w.writer.close() }
            runCatching { w.tmpFile.delete() }
            false
        }
    }

    fun beginMediaWrite(ctx: Context, ref: String): Boolean {
        val safe = safeId(ref)
        val existing = mediaWriters.remove(safe)
        if (existing != null) {
            runCatching { existing.bos.close() }
            runCatching { existing.tmpFile.delete() }
        }
        val tmp = File(stagingDir(ctx), "media_$safe.tmp")
        val target = mediaFile(ctx, safe)
        val fos = FileOutputStream(tmp)
        val bos = BufferedOutputStream(fos, 32 * 1024)
        mediaWriters[safe] = MediaWriter(safe, tmp, target, fos, bos)
        return true
    }

    fun appendMediaChunk(ref: String, base64Chunk: String): Boolean {
        val safe = safeId(ref)
        val w = mediaWriters[safe] ?: return false
        return runCatching {
            val bytes = Base64.decode(base64Chunk, Base64.DEFAULT)
            w.bos.write(bytes)
            true
        }.getOrElse { false }
    }

    fun finishMediaWrite(ref: String): Boolean {
        val safe = safeId(ref)
        val w = mediaWriters.remove(safe) ?: return false
        return runCatching {
            w.bos.flush()
            runCatching { w.fos.fd.sync() }
            w.bos.close()
            // POSIX rename() atomically replaces targetFile when on the same filesystem
            val moved = w.tmpFile.renameTo(w.targetFile)
            if (!moved) {
                w.tmpFile.copyTo(w.targetFile, overwrite = true)
                w.tmpFile.delete()
            }
            true
        }.getOrElse {
            runCatching { w.bos.close() }
            runCatching { w.tmpFile.delete() }
            false
        }
    }

    @Synchronized
    fun commitManifest(ctx: Context, manifestJson: String, force: Boolean): String {
        val root = rootDir(ctx)
        val manifestFile = File(root, MANIFEST_FILE)
        val prevFile = File(root, MANIFEST_PREV_FILE)

        val nextObj = runCatching { JSONObject(manifestJson) }.getOrNull()
            ?: return JSONObject().put("ok", false).put("error", "invalid_manifest").toString()
        val nextRecords = nextObj.optLong("totalRecords", 0L)
        val nextBytes = nextObj.optLong("totalBytes", 0L)

        // 空库异常拦截：防止 WebView 被系统清零后，自动备份把好端端的本地保险箱也覆盖成空库
        if (!force && manifestFile.exists()) {
            val prevObj = runCatching { JSONObject(manifestFile.readText(StandardCharsets.UTF_8)) }.getOrNull()
            if (prevObj != null) {
                val prevRecords = prevObj.optLong("totalRecords", 0L)
                val prevBytes = prevObj.optLong("totalBytes", 0L)
                val criticalWiped = hasCriticalModuleDrop(prevObj, nextObj)
                val sharpDrop = prevRecords >= 10L && nextRecords < (prevRecords * 0.2) && nextBytes < (prevBytes * 0.2)
                if (criticalWiped || sharpDrop || (prevRecords > 0L && nextRecords == 0L)) {
                    return JSONObject()
                        .put("ok", false)
                        .put("anomaly", true)
                        .put("error", "检测到本地关键数据异常归零或暴跌（原 $prevRecords 项 → 现 $nextRecords 项），已保护既有保险箱不被覆盖。")
                        .toString()
                }
            }
        }

        // 先写临时文件 + fsync，再旋转 manifest.prev -> manifest
        val tmpManifest = File(stagingDir(ctx), "manifest.tmp.json")
        runCatching {
            FileOutputStream(tmpManifest).use { fos ->
                fos.write(manifestJson.toByteArray(StandardCharsets.UTF_8))
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            if (manifestFile.exists()) {
                runCatching { manifestFile.copyTo(prevFile, overwrite = true) }
            }
            if (!tmpManifest.renameTo(manifestFile)) {
                tmpManifest.copyTo(manifestFile, overwrite = true)
                tmpManifest.delete()
            }
        }.onFailure { e ->
            runCatching { tmpManifest.delete() }
            return JSONObject().put("ok", false).put("error", e.message ?: "commit_failed").toString()
        }

        // 清单提交成功后，再安全回收不再被 manifest 与 manifest.prev 引用的旧分片与废弃媒体
        gcUnreferencedFiles(ctx, manifestFile, prevFile)

        return JSONObject()
            .put("ok", true)
            .put("createdAt", nextObj.optString("createdAt"))
            .put("totalRecords", nextRecords)
            .put("totalBytes", nextBytes)
            .toString()
    }

    private fun hasCriticalModuleDrop(prevObj: JSONObject, nextObj: JSONObject): Boolean {
        val prevMap = mutableMapOf<String, Long>()
        val prevMods = prevObj.optJSONArray("modules") ?: return false
        for (i in 0 until prevMods.length()) {
            val m = prevMods.optJSONObject(i) ?: continue
            if (m.optBoolean("critical", false)) {
                prevMap[m.optString("id")] = m.optLong("records", 0L)
            }
        }
        val nextMods = nextObj.optJSONArray("modules") ?: return false
        for (i in 0 until nextMods.length()) {
            val m = nextMods.optJSONObject(i) ?: continue
            val id = m.optString("id")
            val prevRec = prevMap[id] ?: 0L
            if (prevRec > 0L && m.optLong("records", 0L) == 0L) {
                return true
            }
        }
        return false
    }

    private fun collectReferencedFiles(obj: JSONObject?, keepSources: MutableSet<String>, keepMedia: MutableSet<String>) {
        if (obj == null) return
        val mods = obj.optJSONArray("modules")
        if (mods != null) {
            for (i in 0 until mods.length()) {
                val m = mods.optJSONObject(i) ?: continue
                val sources = m.optJSONArray("sources") ?: continue
                for (j in 0 until sources.length()) {
                    val s = sources.optJSONObject(j) ?: continue
                    val sk = s.optString("sourceKey")
                    if (sk.isNotBlank()) keepSources.add("${safeId(sk)}.json.gz")
                    val mRefs = s.optJSONArray("mediaRefs")
                    if (mRefs != null) {
                        for (k in 0 until mRefs.length()) {
                            val r = mRefs.optString(k)
                            if (r.isNotBlank()) keepMedia.add("${safeId(r)}.bin")
                        }
                    }
                }
            }
        }
        val topMedia = obj.optJSONArray("mediaRefs")
        if (topMedia != null) {
            for (i in 0 until topMedia.length()) {
                val r = topMedia.optString(i)
                if (r.isNotBlank()) keepMedia.add("${safeId(r)}.bin")
            }
        }
    }

    private fun gcUnreferencedFiles(ctx: Context, manifestFile: File, prevFile: File) {
        runCatching {
            val keepSources = mutableSetOf<String>()
            val keepMedia = mutableSetOf<String>()
            if (manifestFile.exists()) {
                collectReferencedFiles(
                    runCatching { JSONObject(manifestFile.readText(StandardCharsets.UTF_8)) }.getOrNull(),
                    keepSources,
                    keepMedia,
                )
            }
            if (prevFile.exists()) {
                collectReferencedFiles(
                    runCatching { JSONObject(prevFile.readText(StandardCharsets.UTF_8)) }.getOrNull(),
                    keepSources,
                    keepMedia,
                )
            }
            sourcesDir(ctx).listFiles()?.forEach { f ->
                if (!keepSources.contains(f.name)) runCatching { f.delete() }
            }
            mediaDir(ctx).listFiles()?.forEach { f ->
                if (!keepMedia.contains(f.name)) runCatching { f.delete() }
            }
        }
    }

    fun getSummaryJson(ctx: Context): String {
        val manifestFile = File(rootDir(ctx), MANIFEST_FILE)
        if (!manifestFile.exists()) {
            return JSONObject().put("available", false).toString()
        }
        val obj = runCatching { JSONObject(manifestFile.readText(StandardCharsets.UTF_8)) }.getOrNull()
            ?: return JSONObject().put("available", false).toString()
        val vaultBytes = calcDirSize(sourcesDir(ctx)) + calcDirSize(mediaDir(ctx)) + manifestFile.length()
        val mods = obj.optJSONArray("modules") ?: JSONArray()
        return JSONObject()
            .put("available", obj.optLong("totalRecords", 0L) > 0L)
            .put("createdAt", obj.optString("createdAt"))
            .put("totalBytes", obj.optLong("totalBytes", 0L))
            .put("totalRecords", obj.optLong("totalRecords", 0L))
            .put("moduleCount", mods.length())
            .put("hasCredentials", obj.optBoolean("hasCredentials", false))
            .put("vaultDiskBytes", vaultBytes)
            .toString()
    }

    private fun calcDirSize(dir: File): Long {
        if (!dir.exists()) return 0L
        var total = 0L
        dir.listFiles()?.forEach { total += it.length() }
        return total
    }

    fun readManifestJson(ctx: Context): String {
        val f = File(rootDir(ctx), MANIFEST_FILE)
        if (!f.exists()) return ""
        return runCatching { f.readText(StandardCharsets.UTF_8) }.getOrDefault("")
    }

    fun readSourceOpen(ctx: Context, sourceKey: String): String {
        val f = sourceFile(ctx, sourceKey)
        if (!f.exists()) return ""
        return runCatching {
            val handle = UUID.randomUUID().toString()
            val gzip = GZIPInputStream(BufferedInputStream(FileInputStream(f), 32 * 1024))
            val reader = BufferedReader(InputStreamReader(gzip, StandardCharsets.UTF_8), 32 * 1024)
            sourceReaders[handle] = SourceReader(gzip, reader)
            handle
        }.getOrDefault("")
    }

    fun readSourceChunk(handleId: String, maxChars: Int): String {
        val r = sourceReaders[handleId] ?: return ""
        val size = maxChars.coerceIn(1024, 512 * 1024)
        val buf = CharArray(size)
        return runCatching {
            var read = 0
            while (read < size) {
                val n = r.reader.read(buf, read, size - read)
                if (n < 0) break
                read += n
            }
            if (read <= 0) "" else String(buf, 0, read)
        }.getOrDefault("")
    }

    fun readSourceClose(handleId: String) {
        val r = sourceReaders.remove(handleId) ?: return
        runCatching { r.reader.close() }
        runCatching { r.gzip.close() }
    }

    fun readMediaOpen(ctx: Context, ref: String): String {
        val f = mediaFile(ctx, ref)
        if (!f.exists()) return ""
        return runCatching {
            val handle = UUID.randomUUID().toString()
            val bis = BufferedInputStream(FileInputStream(f), 32 * 1024)
            mediaReaders[handle] = MediaReader(bis)
            handle
        }.getOrDefault("")
    }

    fun readMediaChunk(handleId: String, maxBytes: Int): String {
        val r = mediaReaders[handleId] ?: return ""
        val size = maxBytes.coerceIn(4096, 512 * 1024)
        val buf = ByteArray(size)
        return runCatching {
            var read = 0
            while (read < size) {
                val n = r.bis.read(buf, read, size - read)
                if (n < 0) break
                read += n
            }
            if (read <= 0) "" else Base64.encodeToString(buf, 0, read, Base64.NO_WRAP)
        }.getOrDefault("")
    }

    fun readMediaClose(handleId: String) {
        val r = mediaReaders.remove(handleId) ?: return
        runCatching { r.bis.close() }
    }
}
