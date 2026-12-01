package com.frvp.app.domain

import com.frvp.app.model.Kline
import com.frvp.app.model.Pivot
import com.frvp.app.model.PivotType

/**
 * 1:1 port of web/pd_leg_swing.js:
 * Asymmetric LuxAlgo-derived pdLeg(size) swing detection.
 */
object PdLegSwing {
    fun detectPdLegPivots(klines: List<Kline>, size: Int): List<Pivot> {
        val n = klines.size
        if (size < 1 || n <= size) return emptyList()

        val pivots = mutableListOf<Pivot>()
        var leg: Int? = null // 0 = high leg, 1 = low leg

        for (i in size until n) {
            val peakBarIdx = i - size
            val peakHigh = klines[peakBarIdx].high
            val peakLow = klines[peakBarIdx].low

            var windowHighest = Double.NEGATIVE_INFINITY
            var windowLowest = Double.POSITIVE_INFINITY
            for (j in (i - size + 1)..i) {
                val h = klines[j].high
                val l = klines[j].low
                if (h > windowHighest) windowHighest = h
                if (l < windowLowest) windowLowest = l
            }

            val newLegHigh = peakHigh > windowHighest
            val newLegLow = peakLow < windowLowest

            var newLeg = leg
            if (newLegHigh) newLeg = 0
            else if (newLegLow) newLeg = 1

            if (newLeg != leg) {
                if (newLeg == 0) {
                    pivots.add(
                        Pivot(
                            barIndex = peakBarIdx,
                            time = klines[peakBarIdx].time,
                            type = PivotType.H,
                            price = peakHigh,
                            confirmedAt = i,
                        )
                    )
                } else if (newLeg == 1) {
                    pivots.add(
                        Pivot(
                            barIndex = peakBarIdx,
                            time = klines[peakBarIdx].time,
                            type = PivotType.L,
                            price = peakLow,
                            confirmedAt = i,
                        )
                    )
                }
                leg = newLeg
            }
        }
        return pivots
    }
}
