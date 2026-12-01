package com.frvp.app.domain

import com.frvp.app.model.Kline
import com.frvp.app.model.Pivot
import com.frvp.app.model.PivotType
import com.frvp.app.model.RawTrendline
import com.frvp.app.model.TimeframeTrendlines
import com.frvp.app.model.Trendline
import com.frvp.app.model.TrendlineAnchor
import com.frvp.app.model.TrendlinePoint
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * 1:1 port of web/trendlines.js + displayGrid helpers from web/chart.js.
 */
object Trendlines {

    fun buildDisplayGrid(displayKlines: List<Kline>, stepMs: Long, extendBars: Int): List<Long> {
        if (displayKlines.isEmpty()) return emptyList()
        val grid = ArrayList<Long>(displayKlines.size + extendBars)
        for (k in displayKlines) grid.add(k.time)
        val lastTime = displayKlines.last().time
        for (i in 1..extendBars) {
            grid.add(lastTime + i * stepMs)
        }
        return grid
    }

    fun sliceClosedBefore(klines: List<Kline>, targetCloseMs: Long): List<Kline> {
        if (klines.isEmpty()) return emptyList()
        var lo = 0
        var hi = klines.size - 1
        var ans = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            val c = klines[mid].closeTime ?: klines[mid].time
            if (c <= targetCloseMs) {
                ans = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return if (ans < 0) emptyList() else klines.subList(0, ans + 1)
    }

    fun computeTrendlines(
        klines: List<Kline>,
        size: Int,
        tfStepMs: Long,
        tfHorizonBars: Int = 15,
        displayGrid: List<Long>? = null,
        lastHistIdx: Int? = null,
    ): TimeframeTrendlines? {
        if (klines.isEmpty()) return null
        val pivots = PdLegSwing.detectPdLegPivots(klines, size)
        val highs = pivots.filter { it.type == PivotType.H }
        val lows = pivots.filter { it.type == PivotType.L }

        val lastBar = klines.last()
        val upperRaw = buildRawLine(highs)
        val lowerRaw = buildRawLine(lows)

        var maxEndTime = if (tfStepMs > 0) lastBar.time + tfHorizonBars * tfStepMs else lastBar.time
        val apex = computeApex(upperRaw, lowerRaw)
        if (apex != null && upperRaw != null && lowerRaw != null && tfStepMs > 0) {
            val latestAnchorTime = max(upperRaw.p2.time, lowerRaw.p2.time)
            if (apex.time > latestAnchorTime && apex.time > lastBar.time) {
                maxEndTime = min(maxEndTime, apex.time + 2 * tfStepMs)
            }
        }

        val resolvedLastHistIdx = lastHistIdx ?: (displayGrid?.lastIndex ?: 0)
        val upper = upperRaw?.let { projectLine(it, lastBar, maxEndTime, displayGrid, resolvedLastHistIdx) }
        val lower = lowerRaw?.let { projectLine(it, lastBar, maxEndTime, displayGrid, resolvedLastHistIdx) }

        return TimeframeTrendlines(upper = upper, lower = lower, pivots = pivots)
    }

    private fun buildRawLine(pivotList: List<Pivot>): RawTrendline? {
        if (pivotList.size < 2) return null
        val p1 = pivotList[pivotList.size - 2]
        val p2 = pivotList[pivotList.size - 1]
        if (p2.time == p1.time) return null
        val slope = (p2.price - p1.price) / (p2.time - p1.time).toDouble()
        return RawTrendline(
            p1 = TrendlineAnchor(p1.time, p1.price),
            p2 = TrendlineAnchor(p2.time, p2.price),
            slope = slope,
        )
    }

    private fun computeApex(upper: RawTrendline?, lower: RawTrendline?): TrendlineAnchor? {
        if (upper == null || lower == null) return null
        val denom = upper.slope - lower.slope
        if (abs(denom) < 1e-18) return null
        val tApex = (lower.p2.price - upper.p2.price + upper.slope * upper.p2.time - lower.slope * lower.p2.time) / denom
        val pApex = upper.p2.price + upper.slope * (tApex - upper.p2.time)
        return TrendlineAnchor(tApex.toLong(), pApex)
    }

    private fun projectLine(
        raw: RawTrendline,
        lastBar: Kline,
        maxEndTime: Long,
        displayGrid: List<Long>?,
        lastHistIdx: Int,
    ): Trendline? {
        val (p1, p2, slope) = raw
        fun valueAtCalendar(t: Long): Double = p2.price + slope * (t - p2.time).toDouble()

        if (!displayGrid.isNullOrEmpty()) {
            val startLimit = max(p1.time, displayGrid.first())
            val endLimit = min(maxEndTime, displayGrid.last())

            val startIdx = lowerBound(displayGrid, startLimit)
            val endIdx = upperBound(displayGrid, endLimit) - 1

            if (startIdx >= displayGrid.size || endIdx < 0 || endIdx <= startIdx) {
                return null
            }

            val valStart = valueAtCalendar(displayGrid[startIdx])
            val p2IdxRaw = lowerBound(displayGrid, p2.time)
            val hasMidAnchor = p2IdxRaw > startIdx && p2IdxRaw <= endIdx
            val anchorIdx = if (hasMidAnchor) p2IdxRaw else endIdx
            val valAnchor = valueAtCalendar(displayGrid[anchorIdx])
            val barSlope = (valAnchor - valStart) / (anchorIdx - startIdx).toDouble()
            fun valueAtIdx(idx: Int): Double = valStart + barSlope * (idx - startIdx).toDouble()

            val points = mutableListOf(TrendlinePoint(displayGrid[startIdx], valStart))
            if (hasMidAnchor && p2IdxRaw <= lastHistIdx) {
                points.add(TrendlinePoint(displayGrid[p2IdxRaw], valueAtIdx(p2IdxRaw)))
            }

            val futureStart = max(startIdx + 1, lastHistIdx + 1)
            if (futureStart <= endIdx) {
                for (idx in futureStart..endIdx) {
                    points.add(TrendlinePoint(displayGrid[idx], valueAtIdx(idx)))
                }
            } else if (!hasMidAnchor || p2IdxRaw < endIdx) {
                points.add(TrendlinePoint(displayGrid[endIdx], valueAtIdx(endIdx)))
            }

            return Trendline(p1 = p1, p2 = p2, slope = slope, barSlope = barSlope, points = points)
        }

        val points = mutableListOf(
            TrendlinePoint(p1.time, p1.price),
            TrendlinePoint(p2.time, p2.price),
        )
        val endTime = max(lastBar.time, maxEndTime)
        if (endTime > p2.time) {
            points.add(TrendlinePoint(endTime, valueAtCalendar(endTime)))
        }
        return Trendline(p1 = p1, p2 = p2, slope = slope, points = points)
    }

    private fun lowerBound(arr: List<Long>, target: Long): Int {
        var lo = 0
        var hi = arr.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (arr[mid] < target) lo = mid + 1 else hi = mid
        }
        return lo
    }

    private fun upperBound(arr: List<Long>, target: Long): Int {
        var lo = 0
        var hi = arr.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (arr[mid] <= target) lo = mid + 1 else hi = mid
        }
        return lo
    }
}
