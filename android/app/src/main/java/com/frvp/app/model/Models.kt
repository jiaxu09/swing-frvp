package com.frvp.app.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

enum class Timeframe(
    val apiKey: String,
    val displayLabel: String,
    val stepMs: Long,
    val defaultSwingLen: Int,
) {
    TF_4H("4h", "4h", 4L * 3600L * 1000L, 10),
    TF_1D("1d", "1d", 24L * 3600L * 1000L, 50),
    TF_1W("1w", "1W", 7L * 24L * 3600L * 1000L, 12);

    companion object {
        fun fromKey(key: String): Timeframe = entries.firstOrNull { it.apiKey == key } ?: TF_4H
    }
}

@Serializable
data class SymbolInfo(
    val id: String,
    val label: String,
    val source: String = "",
    val symbol: String = "",
)

@Serializable
data class Kline(
    val time: Long,
    val open: Double,
    val high: Double,
    val low: Double,
    val close: Double,
    val volume: Double = 0.0,
    @SerialName("close_time") val closeTime: Long? = null,
)

@Serializable
data class FrvpSnapshot(
    val time: Long,
    @SerialName("close_time") val closeTime: Long? = null,
    val startTime: Long,
    val bars: Int,
    val top: Double,
    val bottom: Double,
    val highStrength: String = "Weak",
    val lowStrength: String = "Weak",
    val vah: Double,
    val poc: Double,
    val valPrice: Double? = null,
    // JSON field is "val", which is a Kotlin keyword, so map via @SerialName("val")
    @SerialName("val") val valueAreaLow: Double = 0.0,
) {
    val endTime: Long get() = time
    val barCount: Int get() = bars
}

@Serializable
data class CalendarEvent(
    val id: Long = 0,
    val title: String,
    val country: String = "",
    val time: Long,
    val importance: Int = 0,
    val actual: String = "",
    val forecast: String = "",
    val previous: String = "",
    val unit: String = "",
)

@Serializable
data class CalendarPayload(
    val updatedAt: Long = 0,
    val events: List<CalendarEvent> = emptyList(),
)

enum class PivotType { H, L }

data class Pivot(
    val barIndex: Int,
    val time: Long,
    val type: PivotType,
    val price: Double,
    val confirmedAt: Int,
)

data class TrendlineAnchor(
    val time: Long,
    val price: Double,
)

data class TrendlinePoint(
    val time: Long,
    val value: Double,
)

data class RawTrendline(
    val p1: TrendlineAnchor,
    val p2: TrendlineAnchor,
    val slope: Double,
)

data class Trendline(
    val p1: TrendlineAnchor,
    val p2: TrendlineAnchor,
    val slope: Double,
    val barSlope: Double? = null,
    val points: List<TrendlinePoint>,
)

data class TimeframeTrendlines(
    val upper: Trendline?,
    val lower: Trendline?,
    val pivots: List<Pivot>,
)
