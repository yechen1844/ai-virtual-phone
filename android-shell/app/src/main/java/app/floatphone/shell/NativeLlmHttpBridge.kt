package app.floatphone.shell

import android.os.Handler
import android.os.Looper
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStreamReader
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 原生 OkHttp 请求桥接器（仅用于本机/局域网地址）：
 * WebView 会拦截 HTTPS 页面对 http://127.0.0.1 等本机地址的请求（混合内容 / 本地网络访问策略），
 * 这类请求改由原生线程直接发，支持普通 JSON 与 SSE 流式，绕开 WebView 的安全限制。
 * 公网 API 仍走网页端 fetch，不经过这里。
 */
object NativeLlmHttpBridge {
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(700, TimeUnit.SECONDS)
        .readTimeout(700, TimeUnit.SECONDS)
        .callTimeout(720, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private val executor = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())

    private class RequestState {
        @Volatile var status: Int = 0
        @Volatile var statusText: String = ""
        @Volatile var contentType: String = ""
        @Volatile var headersReady: Boolean = false
        @Volatile var done: Boolean = false
        @Volatile var aborted: Boolean = false
        @Volatile var error: String = ""
        @Volatile var call: Call? = null
        @Volatile var lastNotifyAt: Long = 0L
        @Volatile var finishedAt: Long = 0L
        val chunks = ConcurrentLinkedQueue<String>()
    }

    private val states = ConcurrentHashMap<String, RequestState>()
    private const val STALE_FINISHED_TTL_MS = 5 * 60_000L

    private fun pruneStaleStates() {
        val now = System.currentTimeMillis()
        val it = states.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            val st = e.value
            if (st.done && st.finishedAt > 0L && now - st.finishedAt > STALE_FINISHED_TTL_MS) {
                it.remove()
            }
        }
    }

    fun start(
        requestId: String,
        method: String,
        url: String,
        headersJson: String,
        body: String,
        stream: Boolean,
    ): Boolean {
        if (requestId.isBlank() || url.isBlank()) return false
        pruneStaleStates()
        val upperMethod = method.ifBlank { "POST" }.uppercase()
        val state = RequestState()
        states.put(requestId, state)?.let { prev ->
            prev.aborted = true
            prev.done = true
            runCatching { prev.call?.cancel() }
        }

        val reqBuilder = runCatching { Request.Builder().url(url) }.getOrNull() ?: run {
            states.remove(requestId)
            return false
        }

        val headersObj = runCatching { JSONObject(headersJson.ifBlank { "{}" }) }.getOrNull()
        var explicitContentType = "application/json; charset=utf-8"
        if (headersObj != null) {
            val it = headersObj.keys()
            while (it.hasNext()) {
                val k = it.next()
                if (headersObj.isNull(k)) continue
                val v = headersObj.optString(k, "")
                if (k.equals("Content-Type", ignoreCase = true) && v.isNotBlank()) {
                    explicitContentType = v
                }
                if (k.isNotBlank() && v.isNotBlank()) {
                    reqBuilder.header(k, v)
                }
            }
        }
        if (upperMethod == "GET" || upperMethod == "HEAD") {
            reqBuilder.method(upperMethod, null)
        } else {
            reqBuilder.method(upperMethod, body.toRequestBody(explicitContentType.toMediaTypeOrNull()))
        }

        val call = httpClient.newCall(reqBuilder.build())
        state.call = call

        executor.execute {
            try {
                call.execute().use { resp ->
                    state.status = resp.code
                    state.statusText = resp.message
                    val cType = resp.header("Content-Type").orEmpty()
                    state.contentType = cType
                    state.headersReady = true
                    notifyWebView(requestId, force = true)

                    val respBody = resp.body
                    val isSse = stream || cType.contains("text/event-stream", ignoreCase = true)
                    if (respBody != null) {
                        if (isSse && resp.isSuccessful) {
                            InputStreamReader(respBody.byteStream(), Charsets.UTF_8).use { reader ->
                                val buf = CharArray(4096)
                                while (!state.aborted) {
                                    val n = reader.read(buf)
                                    if (n < 0) break
                                    if (n > 0) {
                                        state.chunks.add(String(buf, 0, n))
                                        val now = System.currentTimeMillis()
                                        if (now - state.lastNotifyAt >= 50L) {
                                            state.lastNotifyAt = now
                                            notifyWebView(requestId, force = false)
                                        }
                                    }
                                }
                            }
                        } else {
                            val fullText = respBody.string()
                            if (fullText.isNotEmpty() && !state.aborted) {
                                state.chunks.add(fullText)
                            }
                        }
                    }
                    state.done = true
                    state.finishedAt = System.currentTimeMillis()
                    notifyWebView(requestId, force = true)
                }
            } catch (e: Exception) {
                if (!state.aborted) {
                    state.error = e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName
                }
                state.done = true
                state.finishedAt = System.currentTimeMillis()
                notifyWebView(requestId, force = true)
            }
        }
        return true
    }

    fun abort(requestId: String) {
        val state = states[requestId] ?: return
        state.aborted = true
        state.done = true
        runCatching { state.call?.cancel() }
        states.remove(requestId)
    }

    fun drainEventsJson(requestId: String): String {
        val state = states[requestId] ?: return JSONObject().apply {
            put("missing", true)
            put("done", true)
        }.toString()

        val chunkArr = JSONArray()
        while (true) {
            val chunk = state.chunks.poll() ?: break
            chunkArr.put(chunk)
        }
        val out = JSONObject().apply {
            put("status", state.status)
            put("statusText", state.statusText)
            put("contentType", state.contentType)
            put("headersReady", state.headersReady)
            put("chunks", chunkArr)
            put("done", state.done)
            if (state.error.isNotBlank()) put("error", state.error)
        }
        if (state.done && state.chunks.isEmpty()) {
            states.remove(requestId)
        }
        return out.toString()
    }

    private fun notifyWebView(requestId: String, force: Boolean) {
        val wv = MainActivity.webViewRef ?: return
        if (force) {
            stateLastNotifyStamp(requestId)
        }
        mainHandler.post {
            wv.evaluateJavascript(
                "window.__onNativeHttpEvent && window.__onNativeHttpEvent(${JSONObject.quote(requestId)});",
                null,
            )
        }
    }

    private fun stateLastNotifyStamp(requestId: String) {
        states[requestId]?.lastNotifyAt = System.currentTimeMillis()
    }
}
