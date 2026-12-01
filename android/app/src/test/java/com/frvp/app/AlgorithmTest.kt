package com.frvp.app.domain

import com.frvp.app.model.Kline
import com.frvp.app.model.PivotType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlgorithmTest {

    @Test
    fun detectPdLegPivots_findsAlternatingHighAndLow() {
        val klines = listOf(
            Kline(1000L, 10.0, 12.0, 9.0, 11.0),   // L at idx 0
            Kline(2000L, 11.0, 15.0, 10.0, 14.0),  // H at idx 1
            Kline(3000L, 14.0, 14.0, 11.0, 12.0),
            Kline(4000L, 12.0, 11.0, 8.0, 9.0),    // L at idx 3
            Kline(5000L, 9.0, 11.0, 8.5, 10.0),
            Kline(6000L, 10.0, 12.0, 9.5, 11.5),
        )
        val pivots = PdLegSwing.detectPdLegPivots(klines, size = 2)
        assertEquals(3, pivots.size)
        assertEquals(PivotType.L, pivots[0].type)
        assertEquals(0, pivots[0].barIndex)
        assertEquals(PivotType.H, pivots[1].type)
        assertEquals(1, pivots[1].barIndex)
        assertEquals(PivotType.L, pivots[2].type)
        assertEquals(3, pivots[2].barIndex)
    }

    @Test
    fun computeTrendlines_projectsUpperAndLowerLines() {
        val step = 3600_000L
        val klines = (0 until 30).map { i ->
            val t = 1_000_000L + i * step
            val wave = if (i % 6 == 2) 120.0 else if (i % 6 == 5) 80.0 else 100.0
            Kline(t, 100.0, wave + 2.0, wave - 2.0, 100.0, 10.0)
        }
        val grid = Trendlines.buildDisplayGrid(klines, step, 15)
        val result = Trendlines.computeTrendlines(
            klines = klines,
            size = 2,
            tfStepMs = step,
            tfHorizonBars = 15,
            displayGrid = grid,
            lastHistIdx = klines.lastIndex,
        )
        assertNotNull(result)
        assertTrue((result?.upper?.points?.size ?: 0) >= 2)
        assertTrue((result?.lower?.points?.size ?: 0) >= 2)
    }
}
