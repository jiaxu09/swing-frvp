package com.frvp.app.data

import android.content.Context
import com.frvp.app.domain.FrvpCalculator
import com.frvp.app.model.CalendarEvent
import com.frvp.app.model.CalendarPayload
import com.frvp.app.model.FrvpSnapshot
import com.frvp.app.model.Kline
import com.frvp.app.model.SymbolInfo
import com.frvp.app.model.Timeframe
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.concurrent.TimeUnit

class FrvpRepository(context: Context) {
    companion object {
        const val BASE_URL = "https://jiaxu09.github.io/swing-frvp/data"
        const val FRVP_SYMBOL = "BTC"
    }

    private val cacheDir = File(context.cacheDir, "frvp_cache").apply { mkdirs() }
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }
    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    private suspend fun fetchStringWithCache(
        url: String,
        cacheName: String,
        forceRefresh: Boolean,
    ): String = withContext(Dispatchers.IO) {
        val cacheFile = File(cacheDir, cacheName)
        if (!forceRefresh && cacheFile.exists() && cacheFile.length() > 0L) {
            return@withContext cacheFile.readText()
        }
        try {
            val request = Request.Builder()
                .url(url)
                .header("Cache-Control", "no-cache")
                .build()
            client.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw IllegalStateException("HTTP ${resp.code} for $url")
                }
                val body = resp.body?.string() ?: throw IllegalStateException("Empty body for $url")
                cacheFile.writeText(body)
                return@withContext body
            }
        } catch (e: Exception) {
            if (cacheFile.exists() && cacheFile.length() > 0L) {
                return@withContext cacheFile.readText()
            }
            throw e
        }
    }

    suspend fun loadSymbols(forceRefresh: Boolean = false): List<SymbolInfo> {
        val raw = fetchStringWithCache("$BASE_URL/symbols.json", "symbols.json", forceRefresh)
        return json.decodeFromString(raw)
    }

    suspend fun loadKlines(
        symbolId: String,
        forceRefresh: Boolean = false,
    ): Map<Timeframe, List<Kline>> = coroutineScope {
        Timeframe.entries.map { tf ->
            async {
                val url = "$BASE_URL/$symbolId/klines_${tf.apiKey}.json"
                val cacheName = "${symbolId}_klines_${tf.apiKey}.json"
                val raw = fetchStringWithCache(url, cacheName, forceRefresh)
                tf to json.decodeFromString<List<Kline>>(raw)
            }
        }.awaitAll().toMap()
    }

    suspend fun loadFrvpHistory(
        symbolId: String,
        klinesByTf: Map<Timeframe, List<Kline>>,
        forceRefresh: Boolean = false,
    ): Map<Timeframe, List<FrvpSnapshot>> = coroutineScope {
        if (symbolId != FRVP_SYMBOL) return@coroutineScope emptyMap()
        Timeframe.entries.map { tf ->
            async {
                val list = try {
                    val url = "$BASE_URL/$symbolId/frvp_${tf.apiKey}.json"
                    val cacheName = "${symbolId}_frvp_${tf.apiKey}.json"
                    val raw = fetchStringWithCache(url, cacheName, forceRefresh)
                    json.decodeFromString<List<FrvpSnapshot>>(raw)
                } catch (_: Exception) {
                    val tfKlines = klinesByTf[tf].orEmpty()
                    val single = FrvpCalculator.computeSwingFrvp(tfKlines)
                    if (single != null) listOf(single) else emptyList()
                }
                tf to list
            }
        }.awaitAll().toMap()
    }

    suspend fun loadCalendarEvents(forceRefresh: Boolean = false): List<CalendarEvent> {
        return try {
            val raw = fetchStringWithCache(
                "$BASE_URL/calendar_events.json",
                "calendar_events.json",
                forceRefresh,
            )
            val payload = json.decodeFromString<CalendarPayload>(raw)
            val nowMs = System.currentTimeMillis()
            payload.events
                .filter { it.country == "美国" && it.importance >= 4 && it.time > nowMs }
                .sortedBy { it.time }
        } catch (_: Exception) {
            emptyList()
        }
    }
}
