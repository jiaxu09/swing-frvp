package com.frvp.app.domain

import com.frvp.app.model.FrvpSnapshot
import com.frvp.app.model.Kline
import kotlin.math.max
import kotlin.math.min

/**
 * FRVP lookup (from precomputed snapshots) + fallback local computation.
 */
object FrvpCalculator {
    const val DEFAULT_SWING_SIZE = 50
    const val DEFAULT_ROW_SIZE = 100
    const val DEFAULT_VA_PCT = 70

    fun findFrvpAtTime(
        history: List<FrvpSnapshot>,
        targetMs: Long,
        useCloseTime: Boolean,
    ): FrvpSnapshot? {
        if (history.isEmpty()) return null
        var lo = 0
        var hi = history.size - 1
        var ans = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            val item = history[mid]
            val t = if (useCloseTime) (item.closeTime ?: item.time) else item.time
            if (t <= targetMs) {
                ans = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return if (ans >= 0) history[ans] else null
    }

    fun computeSwingFrvp(
        klines: List<Kline>,
        swingSize: Int = DEFAULT_SWING_SIZE,
        rowSize: Int = DEFAULT_ROW_SIZE,
        valueAreaPct: Int = DEFAULT_VA_PCT,
    ): FrvpSnapshot? {
        if (klines.isEmpty()) return null
        var leg = 0
        var prevLeg = 0
        var top: Double? = null
        var bottom: Double? = null
        var lastTopIdx = 0
        var lastBottomIdx = 0
        var trendBias = 0
        var swingHighPrice: Double? = null
        var swingLowPrice: Double? = null
        var prevSwingHighPrice: Double? = null
        var prevSwingLowPrice: Double? = null
        var swingHighCrossed = false
        var swingLowCrossed = false
        var prevClose: Double? = null

        for (i in klines.indices) {
            val k = klines[i]
            if (top == null || k.high >= top) {
                top = k.high
                lastTopIdx = i
            }
            if (bottom == null || k.low <= bottom) {
                bottom = k.low
                lastBottomIdx = i
            }

            if (swingSize >= 1 && i >= swingSize) {
                var winHighest = Double.NEGATIVE_INFINITY
                var winLowest = Double.POSITIVE_INFINITY
                for (j in (i - swingSize + 1)..i) {
                    if (klines[j].high > winHighest) winHighest = klines[j].high
                    if (klines[j].low < winLowest) winLowest = klines[j].low
                }
                val newLegHigh = klines[i - swingSize].high > winHighest
                val newLegLow = klines[i - swingSize].low < winLowest
                if (newLegHigh) leg = 0
                else if (newLegLow) leg = 1
            }

            val change = leg - prevLeg
            prevLeg = leg
            if (change != 0) {
                if (change == 1) {
                    bottom = klines[i - swingSize].low
                    lastBottomIdx = i - swingSize
                    swingLowPrice = bottom
                    swingLowCrossed = false
                } else {
                    top = klines[i - swingSize].high
                    lastTopIdx = i - swingSize
                    swingHighPrice = top
                    swingHighCrossed = false
                }
            }

            if (swingHighPrice != null && prevSwingHighPrice != null && prevClose != null &&
                prevClose <= prevSwingHighPrice && k.close > swingHighPrice && !swingHighCrossed
            ) {
                trendBias = 1
                swingHighCrossed = true
            }
            if (swingLowPrice != null && prevSwingLowPrice != null && prevClose != null &&
                prevClose >= prevSwingLowPrice && k.close < swingLowPrice && !swingLowCrossed
            ) {
                trendBias = -1
                swingLowCrossed = true
            }

            prevClose = k.close
            prevSwingHighPrice = swingHighPrice
            prevSwingLowPrice = swingLowPrice
        }

        val rangeStart = min(lastTopIdx, lastBottomIdx)
        val rangeEnd = klines.lastIndex
        val slice = klines.subList(rangeStart, rangeEnd + 1)
        val finalTop = top ?: klines.last().high
        val finalBottom = bottom ?: klines.last().low
        val span = finalTop - finalBottom

        if (span <= 0.0 || slice.isEmpty()) {
            val last = klines.last()
            return FrvpSnapshot(
                time = last.time,
                closeTime = last.closeTime,
                startTime = klines[rangeStart].time,
                bars = slice.size,
                top = finalTop,
                bottom = finalBottom,
                highStrength = if (trendBias == -1) "Strong" else "Weak",
                lowStrength = if (trendBias == 1) "Strong" else "Weak",
                vah = finalTop,
                poc = (finalTop + finalBottom) / 2.0,
                valueAreaLow = finalBottom,
            )
        }

        val step = span / rowSize.toDouble()
        val bins = DoubleArray(rowSize)
        var totalVol = 0.0
        for (bar in slice) {
            val loIdx = max(0, min(rowSize - 1, ((bar.low - finalBottom) / step).toInt()))
            val hiIdx = max(0, min(rowSize - 1, ((bar.high - finalBottom) / step).toInt()))
            val count = hiIdx - loIdx + 1
            val vPerBin = bar.volume / count.toDouble()
            for (b in loIdx..hiIdx) {
                bins[b] += vPerBin
            }
            totalVol += bar.volume
        }

        var pocIdx = 0
        for (b in 1 until rowSize) {
            if (bins[b] > bins[pocIdx]) pocIdx = b
        }

        val targetVol = totalVol * (valueAreaPct / 100.0)
        var accVol = bins[pocIdx]
        var vaLowIdx = pocIdx
        var vaHighIdx = pocIdx
        while (accVol < targetVol && (vaLowIdx > 0 || vaHighIdx < rowSize - 1)) {
            val lowerVol = if (vaLowIdx > 0) bins[vaLowIdx - 1] else -1.0
            val upperVol = if (vaHighIdx < rowSize - 1) bins[vaHighIdx + 1] else -1.0
            if (upperVol >= lowerVol) {
                vaHighIdx++
                accVol += bins[vaHighIdx]
            } else {
                vaLowIdx--
                accVol += bins[vaLowIdx]
            }
        }

        val last = klines.last()
        return FrvpSnapshot(
            time = last.time,
            closeTime = last.closeTime,
            startTime = klines[rangeStart].time,
            bars = slice.size,
            top = finalTop,
            bottom = finalBottom,
            highStrength = if (trendBias == -1) "Strong" else "Weak",
            lowStrength = if (trendBias == 1) "Strong" else "Weak",
            vah = finalBottom + (vaHighIdx + 1) * step,
            poc = finalBottom + (pocIdx + 0.5) * step,
            valueAreaLow = finalBottom + vaLowIdx * step,
        )
    }
}
